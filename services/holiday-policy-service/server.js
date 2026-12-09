// holiday-policy-service/server.js
import { grpc, loadProto } from '@jury-hrms/proto';
import { prisma, checkDbConnection } from '@jury-hrms/db/client.js';
import dotenv from 'dotenv';
dotenv.config();

const PORT = process.env.HOLIDAY_POLICY_SERVICE_PORT || 5080;
const holidayPolicyProto = loadProto('holiday_policy');

function toApiPolicy(p) {
    if (!p) return null;
    return {
        id: p.id,
        organization_id: p.organizationId,
        name: p.name,
        is_active: p.isActive,
        max_restricted_per_year: p.maxRestrictedPerYear ?? 0,

        created_at: p.createdAt?.toISOString() || '',
        updated_at: p.updatedAt?.toISOString() || '',
    };
}

const impl = {
    /* --------------------------------------------------------
       CREATE POLICY
    -------------------------------------------------------- */
    CreateHolidayPolicy: async (call, cb) => {
        try {
            const { organization_id, name, max_restricted_per_year } = call.request;

            const policy = await prisma.holidayPolicies.create({
                data: {
                    organizationId: organization_id,
                    name,
                    isActive: true,
                    maxRestrictedPerYear:
                        typeof max_restricted_per_year === 'number' && max_restricted_per_year > 0
                            ? max_restricted_per_year
                            : null,
                },
            });

            cb(null, {
                policy: toApiPolicy(policy),
                message: 'Holiday policy created',
            });
        } catch (e) {
            cb({ code: grpc.status.INTERNAL, message: e.message });
        }
    },

    /* --------------------------------------------------------
       UPDATE POLICY
    -------------------------------------------------------- */
    UpdateHolidayPolicy: async (call, cb) => {
        try {
            const { policy_id, name, is_active, max_restricted_per_year } = call.request;

            const policy = await prisma.holidayPolicies.update({
                where: { id: policy_id },
                data: {
                    name: name ?? undefined,
                    isActive: typeof is_active === 'boolean' ? is_active : undefined,
                    ...(typeof max_restricted_per_year === 'number'
                        ? {
                            maxRestrictedPerYear:
                                max_restricted_per_year > 0 ? max_restricted_per_year : null,
                        }
                        : {}),
                },
            });

            cb(null, {
                policy: toApiPolicy(policy),
                message: 'Holiday policy updated',
            });
        } catch (e) {
            if (e.code === 'P2025') {
                return cb({ code: grpc.status.NOT_FOUND, message: 'Policy not found' });
            }
            cb({ code: grpc.status.INTERNAL, message: e.message });
        }
    },

    /* --------------------------------------------------------
       DELETE POLICY
    -------------------------------------------------------- */
    DeleteHolidayPolicy: async (call, cb) => {
        try {
            const { policy_id } = call.request;

            await prisma.holidayPolicies.update({
                where: { id: policy_id },
                data: { deletedAt: new Date(), isActive: false },
            });

            cb(null, {
                success: true,
                message: 'Holiday policy deleted',
            });
        } catch (e) {
            if (e.code === 'P2025') {
                return cb({ code: grpc.status.NOT_FOUND, message: 'Policy not found' });
            }
            cb({ code: grpc.status.INTERNAL, message: e.message });
        }
    },

    /* --------------------------------------------------------
       GET SINGLE POLICY
    -------------------------------------------------------- */
    GetHolidayPolicy: async (call, cb) => {
        try {
            const { policy_id } = call.request;

            const policy = await prisma.holidayPolicies.findFirst({
                where: { id: policy_id },
            });

            if (!policy) {
                return cb(null, {
                    policy: null,
                    message: 'Not found',
                });
            }

            cb(null, {
                policy: toApiPolicy(policy),
                message: 'Success',
            });
        } catch (e) {
            cb({ code: grpc.status.INTERNAL, message: e.message });
        }
    },

    /* --------------------------------------------------------
       LIST POLICIES (with filters + total_count)
    -------------------------------------------------------- */
    ListHolidayPolicies: async (call, cb) => {
        try {
            const { organization_id, is_active_only } = call.request;

            // NOTE: We use isActive filter instead of deletedAt=null because
            // Prisma 6.x MongoDB skips null fields on create, so deletedAt
            // may not exist on documents, causing deletedAt=null queries to
            // return empty results. isActive is a required Boolean with
            // @default(true) so it is always written.
            const where = {
                organizationId: organization_id,
                isActive: true,
            };

            const [rows, count] = await Promise.all([
                prisma.holidayPolicies.findMany({
                    where,
                    orderBy: { createdAt: 'desc' },
                }),
                prisma.holidayPolicies.count({ where }),
            ]);

            cb(null, {
                policies: rows.map(toApiPolicy),
                total_count: count,
            });
        } catch (e) {
            cb({ code: grpc.status.INTERNAL, message: e.message });
        }
    },
};

async function main() {
    await checkDbConnection('holiday-policy-service');

    const server = new grpc.Server();
    server.addService(holidayPolicyProto.HolidayPolicyService.service, impl);

    await new Promise((resolve, reject) => {
        server.bindAsync(
            `0.0.0.0:${PORT}`,
            grpc.ServerCredentials.createInsecure(),
            (err) => (err ? reject(err) : resolve())
        );
    });

    console.log(`[holiday-policy-service] gRPC running on :${PORT}`);

    const shutdown = async (signal) => {
        console.log(`\n[holiday-policy-service] ${signal} received, shutting down...`);
        server.tryShutdown(async () => {
            await prisma.$disconnect();
            process.exit(0);
        });
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((e) => {
    console.error('[holiday-policy-service] Fatal:', e);
    process.exit(1);
});
