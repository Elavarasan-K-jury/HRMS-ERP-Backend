/**
 * Seed: time_tracking module + permissions (Phase 1.1).
 * Run: node packages/db/prisma/seed-time-tracking-policy-module.js
 *
 * Follows the seed-attendance-regularisation-module.js precedent (upsert-only,
 * never deletes), with one addition: it grants the permissions to the system
 * Admin role (idempotent create-if-missing — no deleteMany, so any permissions
 * granted via the Roles UI are never revoked). The keys are also registered in
 * seed.js PERMISSIONS so future full-seed runs keep the Admin role grant.
 */
import { prisma } from '../client.js';

async function main() {
    console.log('=== Seeding time_tracking module ===');

    const MODULE_KEY = 'time_tracking';

    // Upsert module
    const mod = await prisma.adminModule.upsert({
        where: { key: MODULE_KEY },
        update: {},
        create: {
            key: MODULE_KEY,
            name: 'Time Tracking Policy',
        }
    });
    console.log(`Module: ${mod.key} (${mod.id})`);

    // Upsert permissions
    const perms = [
        { key: 'time_tracking.view', name: 'View Time Tracking Policies', description: 'View time tracking policies, assignments, and resolutions' },
        { key: 'time_tracking.manage', name: 'Manage Time Tracking Policies', description: 'Create, update, archive time tracking policies, and manage assignments' },
    ].map(p => ({ ...p, group: 'Attendance' }));

    const ADMIN_ROLE_ID = '000000000000000000000002'; // system "Admin" role (all non-super permissions)

    for (const p of perms) {
        const perm = await prisma.adminPermission.upsert({
            where: { key: p.key },
            update: {},
            create: {
                key: p.key,
                name: p.name,
                description: p.description,
                group: p.group,
            },
        });
        console.log(`Permission: ${perm.key} (${perm.id})`);

        // Grant to Admin role — idempotent, additive only.
        const existing = await prisma.adminRolePermissions.findFirst({
            where: { roleId: ADMIN_ROLE_ID, permissionId: perm.id, deletedAt: null },
        });
        if (existing) {
            console.log(`  = already granted to Admin role (${existing.id})`);
        } else {
            const rp = await prisma.adminRolePermissions.create({
                data: { roleId: ADMIN_ROLE_ID, permissionId: perm.id, deletedAt: null },
            });
            console.log(`  + granted to Admin role (${rp.id})`);
        }
    }

    console.log('\n=== Done ===');
}

main()
    .catch((e) => { console.error('Fatal:', e); process.exit(1); })
    .finally(() => prisma.$disconnect());
