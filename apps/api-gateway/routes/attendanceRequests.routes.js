// Unified employee "Attendance Requests" feed.
//
// GET /attendance/requests?type=<wfh|regularization|partial|shift|weekoff>&from&to
//
// Aggregates the request sources that already exist in the platform:
//   - wfh           -> WorkdayRequests (ON_DUTY / WORK_FROM_HOME)
//   - regularization -> AttendanceRegularisation
//   - partial       -> WorkdayRequests (PARTIAL_DAY)
//   - shift         -> not modelled yet (empty list)
//   - weekoff       -> not modelled yet (empty list)
//
// Returns { items, total, page, pageSize }. Pagination is performed on the
// client (page size 10); this endpoint returns the full filtered set.
import { prisma } from '@jury-hrms/db/client.js';
import { checkPermission } from '../middlewares/require_permission.js';
import { resolveTrustedOrganization } from '../utils/organization_context.js';

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

function dayKey(date) {
    const d = new Date(date);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function iso(value) {
    if (!value) return '';
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

function parseDateKey(value) {
    if (!value || !DATE_KEY.test(String(value))) return null;
    const d = new Date(`${value}T00:00:00`);
    return Number.isNaN(d.getTime()) ? null : d;
}

function endOfDay(date) {
    const d = new Date(date);
    d.setHours(23, 59, 59, 999);
    return d;
}

async function resolveOrgId(c) {
    const contextOrg = c.get('organizationId');
    if (contextOrg) return contextOrg;
    const employeeId = c.get('employeeId');
    if (employeeId) {
        const emp = await prisma.organizationEmployees.findFirst({
            where: { id: employeeId },
            select: { organizationId: true },
        });
        return emp?.organizationId || null;
    }
    if (c.get('adminId')) {
        const ctx = await resolveTrustedOrganization(c);
        return ctx.ok ? ctx.organizationId : null;
    }
    return null;
}

function normalizeStatus(status) {
    const value = String(status || '').toUpperCase();
    if (value === 'IN_PROGRESS') return 'PENDING';
    if (value === 'COMPLETED') return 'APPROVED';
    return value;
}

async function resolveActorNames(ids) {
    const unique = [...new Set((ids || []).filter((id) => id && OBJECT_ID.test(String(id))))];
    if (!unique.length) return {};
    const [employees, admins] = await Promise.all([
        prisma.organizationEmployees.findMany({
            where: { id: { in: unique } },
            select: { id: true, fullName: true },
        }),
        prisma.admins.findMany({
            where: { id: { in: unique } },
            select: { id: true, email: true },
        }),
    ]);
    const map = {};
    for (const emp of employees) {
        if (emp.fullName) map[emp.id] = emp.fullName;
    }
    for (const admin of admins) {
        if (!map[admin.id] && admin.email) map[admin.id] = admin.email.split('@')[0];
    }
    return map;
}

function actionBlock({ status, actorId, actorName, actionDate, nextApprover }) {
    return {
        lastActionBy: {
            name: actorName || (status === 'PENDING' ? '' : 'HR'),
            date: iso(actionDate),
        },
        nextApprover: status === 'PENDING' ? (nextApprover || 'HR') : '',
    };
}

export default function registerAttendanceRequestsRoutes({ openapi }) {
    openapi(
        {
            method: 'get',
            path: '/attendance/requests',
            tags: ['Attendance Requests'],
            summary: 'Unified employee attendance request feed',
            parameters: [
                { name: 'type', in: 'query', schema: { type: 'string' }, description: 'wfh | regularization | partial | shift | weekoff' },
                { name: 'from', in: 'query', schema: { type: 'string' } },
                { name: 'to', in: 'query', schema: { type: 'string' } },
                { name: 'employee_id', in: 'query', schema: { type: 'string' } },
            ],
            responses: { 200: { description: 'OK' } },
        },
        async (c) => {
            try {
                const organizationId = await resolveOrgId(c);
                if (!organizationId) return c.json({ error: 'Could not resolve organization' }, 400);

                const adminId = c.get('adminId');
                const ownEmployeeId = c.get('employeeId');
                let employeeId = ownEmployeeId || '';
                if (!employeeId) {
                    if (!adminId) return c.json({ error: 'Unauthorized' }, 401);
                    if (!(await checkPermission(adminId, 'attendance.view')) && !(await checkPermission(adminId, 'attendance.manage'))) {
                        return c.json({ error: 'Insufficient permissions' }, 403);
                    }
                    employeeId = c.req.query('employee_id') || '';
                }

                const type = String(c.req.query('type') || 'regularization').toLowerCase();
                const fromDate = parseDateKey(c.req.query('from') || c.req.query('date_from') || '');
                const toDate = parseDateKey(c.req.query('to') || c.req.query('date_to') || '');
                const empFilter = employeeId && OBJECT_ID.test(employeeId) ? { employeeId } : {};

                let items = [];

                if (type === 'regularization' || type === 'regularisation') {
                    const where = { organizationId, deletedAt: null, ...empFilter };
                    if (fromDate || toDate) {
                        where.date = {};
                        if (fromDate) where.date.gte = fromDate;
                        if (toDate) where.date.lte = toDate;
                    }
                    const rows = await prisma.attendanceRegularisation.findMany({
                        where,
                        orderBy: { date: 'desc' },
                        take: 500,
                    });
                    const names = await resolveActorNames(rows.map((r) => r.updatedBy || r.cancelledBy || r.createdBy));
                    items = rows.map((r) => {
                        const status = normalizeStatus(r.status);
                        const actorId = r.cancelledBy || r.updatedBy || r.createdBy;
                        const actionDate = r.cancelledAt || r.updatedAt || r.createdAt;
                        const logTime = r.requestedOutTime || r.requestedInTime || r.updatedAt;
                        return {
                            id: r.id,
                            kind: 'REGULARISATION',
                            date: iso(r.date),
                            dateValue: r.date ? dayKey(r.date) : '',
                            requestedIn: iso(r.requestedInTime),
                            requestedOut: iso(r.requestedOutTime),
                            note: r.note || '',
                            reason: r.type === 'EXEMPT_PENALTY' ? 'Penalty exemption' : (r.rejectReason || 'Log correction'),
                            status,
                            ...actionBlock({
                                status,
                                actorId,
                                actorName: names[actorId],
                                actionDate,
                                nextApprover: 'HR',
                            }),
                            log: {
                                label: r.type === 'EXEMPT_PENALTY' ? 'New Entry' : 'Updated Entry',
                                time: iso(logTime),
                                from: iso(r.requestedInTime),
                            },
                        };
                    });
                } else if (type === 'wfh' || type === 'od' || type === 'wfh_od') {
                    const where = {
                        organizationId,
                        deletedAt: null,
                        type: { in: ['ON_DUTY', 'WORK_FROM_HOME'] },
                        ...empFilter,
                    };
                    if (fromDate || toDate) {
                        where.startDate = {};
                        if (fromDate) where.startDate.gte = fromDate;
                        if (toDate) where.startDate.lte = endOfDay(toDate);
                    }
                    const rows = await prisma.workdayRequests.findMany({
                        where,
                        orderBy: { startDate: 'desc' },
                        take: 500,
                    });
                    const names = await resolveActorNames(rows.map((r) => r.approvedBy));
                    items = rows.map((r) => {
                        const status = normalizeStatus(r.status);
                        return {
                            id: r.id,
                            kind: 'ON_DUTY',
                            date: iso(r.startDate),
                            dateValue: r.startDate ? dayKey(r.startDate) : '',
                            requestType: String(r.type).toUpperCase() === 'WORK_FROM_HOME' ? 'WFH' : 'OD',
                            note: r.reason || r.purpose || '',
                            status,
                            ...actionBlock({
                                status,
                                actorId: r.approvedBy,
                                actorName: names[r.approvedBy],
                                actionDate: r.approvedAt || r.updatedAt,
                                nextApprover: 'HR',
                            }),
                            log: null,
                        };
                    });
                } else if (type === 'partial') {
                    const where = { organizationId, deletedAt: null, type: 'PARTIAL_DAY', ...empFilter };
                    if (fromDate || toDate) {
                        where.startDate = {};
                        if (fromDate) where.startDate.gte = fromDate;
                        if (toDate) where.startDate.lte = endOfDay(toDate);
                    }
                    const rows = await prisma.workdayRequests.findMany({
                        where,
                        orderBy: { startDate: 'desc' },
                        take: 500,
                    });
                    const names = await resolveActorNames(rows.map((r) => r.approvedBy));
                    items = rows.map((r) => {
                        const status = normalizeStatus(r.status);
                        return {
                            id: r.id,
                            kind: 'PARTIAL_DAY',
                            date: iso(r.startDate),
                            dateValue: r.startDate ? dayKey(r.startDate) : '',
                            from: iso(r.startTime),
                            to: iso(r.endTime),
                            partialMinutes: r.partialMinutes ?? null,
                            partialType: r.partialDayType || '',
                            note: r.reason || '',
                            status,
                            ...actionBlock({
                                status,
                                actorId: r.approvedBy,
                                actorName: names[r.approvedBy],
                                actionDate: r.approvedAt || r.updatedAt,
                                nextApprover: 'HR',
                            }),
                            log: null,
                        };
                    });
                } else if (type === 'shift' || type === 'weekoff' || type === 'week_off') {
                    items = [];
                } else {
                    return c.json({ error: 'Invalid type' }, 400);
                }

                return c.json({
                    items,
                    total: items.length,
                    page: 1,
                    pageSize: 10,
                });
            } catch (error) {
                console.error('[attendance-requests] list failed:', error);
                return c.json({ error: error.message || 'Failed to list attendance requests' }, 500);
            }
        }
    );
}
