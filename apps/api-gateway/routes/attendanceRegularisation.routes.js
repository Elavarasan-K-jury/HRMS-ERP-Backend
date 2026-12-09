import { requirePermission, checkPermission } from '../middlewares/require_permission.js';
import { regularisationClient } from '../grpc/regularization.client.js';
import { prisma } from '@jury-hrms/db/client.js';
import { resolveTrustedOrganization } from '../utils/organization_context.js';

const VIEW_PERM = requirePermission('attendance_regularisation.view', 'attendance.view', 'attendance.manage');
const MANAGE_PERM = requirePermission('attendance_regularisation.manage', 'attendance.manage', 'attendance.edit');

function grpcToHttpStatus(code) {
    switch (code) {
        case 3: return 400;   // INVALID_ARGUMENT
        case 4: return 404;   // DEADLINE_EXCEEDED→unused; NOT_FOUND=5
        case 5: return 404;   // NOT_FOUND
        case 6: return 409;   // ALREADY_EXISTS
        case 7: return 403;   // PERMISSION_DENIED
        case 9: return 412;   // FAILED_PRECONDITION
        case 13: return 500;  // INTERNAL
        case 16: return 401;  // UNAUTHENTICATED
        default: return 500;
    }
}

/**
 * Resolve organizationId for the authenticated principal.
 * - Context organization (if a trusted middleware already set it) wins.
 * - Employee: fetched from the employee's own record (client org ignored).
 * - Admin: resolved from the verified-membership organization context
 *   (Phase 3D trusted helper; requested x-org-id must match a membership).
 */
async function resolveOrgId(c) {
    let organizationId = c.get('organizationId');
    if (organizationId) return organizationId;
    const employeeId = c.get('employeeId');
    if (!employeeId) {
        if (c.get('adminId')) {
            const ctx = await resolveTrustedOrganization(c);
            return ctx.ok ? ctx.organizationId : null;
        }
        return null;
    }
    const emp = await prisma.organizationEmployees.findFirst({
        where: { id: employeeId },
        select: { organizationId: true },
    });
    return emp?.organizationId || null;
}

export default function registerRegularisationRoutes({ openapi }) {
    /* --------------------------------------------------------
       POST /attendance/regularise
       Employee submits a regularisation request
    -------------------------------------------------------- */
    openapi(
        {
            method: 'post',
            path: '/attendance/regularise',
            tags: ['Attendance Regularisation'],
            summary: 'Submit a regularisation request',
            requestBody: {
                content: {
                    'application/json': {
                        schema: {
                            type: 'object',
                            required: ['type', 'note'],
                            properties: {
                                attendance_id: { type: 'string' },
                                date: { type: 'string', description: 'YYYY-MM-DD, used if no attendance_id' },
                                type: { type: 'string', enum: ['ADJUST_LOGS', 'EXEMPT_PENALTY'] },
                                requested_in_time: { type: 'string', description: 'ISO DateTime, required for ADJUST_LOGS' },
                                requested_out_time: { type: 'string', description: 'ISO DateTime, required for ADJUST_LOGS' },
                                note: { type: 'string' },
                            },
                        },
                    },
                },
            },
            responses: {
                200: { description: 'Regularisation created' },
            },
        },
        async (c) => {
            try {
                const body = await c.req.json();
                const employeeId = c.get('employeeId');
                const organizationId = await resolveOrgId(c);
                if (!organizationId) {
                    return c.json({ error: 'Could not resolve organization for employee' }, 400);
                }

                const result = await new Promise((resolve, reject) => {
                    regularisationClient.CreateRegularisation(
                        {
                            organization_id: organizationId,
                            employee_id: employeeId,
                            attendance_id: body.attendance_id || '',
                            date: body.date || '',
                            type: body.type,
                            requested_in_time: body.requested_in_time || '',
                            requested_out_time: body.requested_out_time || '',
                            note: body.note,
                        },
                        (err, resp) => (err ? reject(err) : resolve(resp))
                    );
                });

                return c.json({ success: true, regularisation: result.regularisation });
            } catch (error) {
                return c.json(
                    { error: error.details || error.message || 'Failed to submit regularisation' },
                    grpcToHttpStatus(error.code) || 500,
                );
            }
        }
    );

    /* --------------------------------------------------------
       GET /attendance/regularise
       List regularisation requests (own or team)
       RBAC: no permission needed for own requests; VIEW_PERM required
       when viewing another employee's requests (employee_id param).
    -------------------------------------------------------- */
    openapi(
        {
            method: 'get',
            path: '/attendance/regularise',
            tags: ['Attendance Regularisation'],
            summary: 'List regularisation requests',
            parameters: [
                { name: 'status', in: 'query', schema: { type: 'string' } },
                { name: 'date_from', in: 'query', schema: { type: 'string' } },
                { name: 'date_to', in: 'query', schema: { type: 'string' } },
                { name: 'employee_id', in: 'query', schema: { type: 'string' }, description: 'Manager/admin filter — requires attendance_regularisation.view permission' },
            ],
            responses: {
                200: { description: 'List of regularisations' },
            },
        },
        async (c) => {
            const query = c.req.query();
            const authEmployeeId = c.get('employeeId');
            const organizationId = await resolveOrgId(c);
            if (!organizationId) {
                return c.json({ error: 'Could not resolve organization for employee' }, 400);
            }

            // RBAC: if viewing another employee's data, require VIEW_PERM
            const targetEmployeeId = query.employee_id || authEmployeeId;
            if (query.employee_id && query.employee_id !== authEmployeeId) {
                // Manager/admin viewing someone else — check permission
                const hasPermission = await checkPermission(c.get('adminId'), 'attendance_regularisation.view');
                if (!hasPermission) {
                    return c.json({ error: 'Insufficient permissions to view other employees\' regularisations' }, 403);
                }
            }

            const result = await new Promise((resolve, reject) => {
                regularisationClient.ListRegularisations(
                    {
                        employee_id: targetEmployeeId,
                        organization_id: organizationId,
                        status: query.status || '',
                        date_from: query.date_from || '',
                        date_to: query.date_to || '',
                    },
                    (err, resp) => (err ? reject(err) : resolve(resp))
                );
            });

            return c.json({ success: true, regularisations: result.regularisations });
        }
    );

    /* --------------------------------------------------------
       GET /attendance/regularise/usage
    -------------------------------------------------------- */
    openapi(
        {
            method: 'get',
            path: '/attendance/regularise/usage',
            tags: ['Attendance Regularisation'],
            summary: 'Get monthly regularisation usage/limit',
            parameters: [
                { name: 'employee_id', in: 'query', schema: { type: 'string' } },
                { name: 'month', in: 'query', schema: { type: 'string' }, description: 'YYYY-MM' },
            ],
            responses: { 200: { description: 'Usage' } },
        },
        async (c) => {
            try {
                const query = c.req.query();
                const authEmployeeId = c.get('employeeId');
                const organizationId = await resolveOrgId(c);
                if (!organizationId) return c.json({ error: 'Could not resolve organization' }, 400);
                const targetEmployeeId = query.employee_id || authEmployeeId;
                if (query.employee_id && query.employee_id !== authEmployeeId) {
                    const hasPermission = await checkPermission(c.get('adminId'), 'attendance_regularisation.view');
                    if (!hasPermission) return c.json({ error: 'Insufficient permissions' }, 403);
                }
                const result = await new Promise((resolve, reject) => {
                    regularisationClient.GetRegularisationUsage({ organization_id: organizationId, employee_id: targetEmployeeId, month: query.month || '' }, (err, resp) => err ? reject(err) : resolve(resp));
                });
                return c.json({ success: true, ...result });
            } catch (error) {
                return c.json({ error: error.details || error.message || 'Failed to fetch usage' }, grpcToHttpStatus(error.code) || 500);
            }
        }
    );

    /* --------------------------------------------------------
       GET /attendance/regularise/:id
       Detail view
    -------------------------------------------------------- */
    openapi(
        {
            method: 'get',
            path: '/attendance/regularise/{id}',
            tags: ['Attendance Regularisation'],
            summary: 'Get regularisation detail',
            parameters: [
                { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            ],
            responses: {
                200: { description: 'Regularisation detail' },
                404: { description: 'Not found' },
            },
        },
        async (c) => {
            const id = c.req.param('id');

            const result = await new Promise((resolve, reject) => {
                regularisationClient.GetRegularisation(
                    { regularisation_id: id },
                    (err, resp) => (err ? reject(err) : resolve(resp))
                );
            });

            return c.json({ success: true, regularisation: result.regularisation });
        }
    );

    /* --------------------------------------------------------
       PUT /attendance/regularise/:id
    -------------------------------------------------------- */
    openapi(
        {
            method: 'put', path: '/attendance/regularise/{id}', tags: ['Attendance Regularisation'], summary: 'Edit pending regularisation',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { type:{type:'string'}, requested_in_time:{type:'string'}, requested_out_time:{type:'string'}, note:{type:'string'} } } } } },
            responses: { 200: { description: 'Updated' } },
        },
        async (c) => {
            try {
                const id = c.req.param('id');
                const body = await c.req.json();
                const employeeId = c.get('employeeId');
                const organizationId = await resolveOrgId(c);
                if (!organizationId) return c.json({ error: 'Could not resolve organization' }, 400);
                const result = await new Promise((resolve, reject) => {
                    regularisationClient.UpdateRegularisation({ regularisation_id: id, organization_id: organizationId, employee_id: body.employee_id || employeeId || '', type: body.type || '', requested_in_time: body.requested_in_time || '', requested_out_time: body.requested_out_time || '', note: body.note || '' }, (err, resp) => err ? reject(err) : resolve(resp));
                });
                return c.json({ success: true, regularisation: result.regularisation });
            } catch (error) { return c.json({ error: error.details || error.message || 'Failed to update regularisation' }, grpcToHttpStatus(error.code) || 500); }
        }
    );

    /* --------------------------------------------------------
       POST /attendance/regularise/:id/cancel
    -------------------------------------------------------- */
    openapi(
        {
            method: 'post', path: '/attendance/regularise/{id}/cancel', tags: ['Attendance Regularisation'], summary: 'Cancel pending regularisation',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { reason:{type:'string'} } } } } },
            responses: { 200: { description: 'Cancelled' } },
        },
        async (c) => {
            try {
                const id = c.req.param('id');
                const body = await c.req.json().catch(()=>({}));
                const employeeId = c.get('employeeId');
                const organizationId = await resolveOrgId(c);
                if (!organizationId) return c.json({ error: 'Could not resolve organization' }, 400);
                const result = await new Promise((resolve, reject) => {
                    regularisationClient.CancelRegularisation({ regularisation_id: id, organization_id: organizationId, employee_id: body.employee_id || employeeId || '', reason: body.reason || '' }, (err, resp) => err ? reject(err) : resolve(resp));
                });
                return c.json({ success: true, regularisation: result.regularisation });
            } catch (error) { return c.json({ error: error.details || error.message || 'Failed to cancel regularisation' }, grpcToHttpStatus(error.code) || 500); }
        }
    );

    /* --------------------------------------------------------
       POST /attendance/regularise/bulk
       Admin bulk regularise — bypasses approval, requires manage perm
    -------------------------------------------------------- */
    openapi(
        {
            method: 'post',
            path: '/attendance/regularise/bulk',
            tags: ['Attendance Regularisation'],
            summary: 'Bulk regularise (admin, bypasses approval)',
            security: [{ bearerAuth: [] }],
            requestBody: {
                content: {
                    'application/json': {
                        schema: {
                            type: 'object',
                            required: ['items', 'confirmation_flag'],
                            properties: {
                                confirmation_flag: { type: 'string', description: 'Must be CONFIRMED' },
                                items: {
                                    type: 'array',
                                    items: {
                                        type: 'object',
                                        required: ['employee_id', 'date', 'type', 'note'],
                                        properties: {
                                            employee_id: { type: 'string' },
                                            attendance_id: { type: 'string' },
                                            date: { type: 'string' },
                                            type: { type: 'string', enum: ['ADJUST_LOGS', 'EXEMPT_PENALTY'] },
                                            requested_in_time: { type: 'string' },
                                            requested_out_time: { type: 'string' },
                                            note: { type: 'string' },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
            responses: {
                200: { description: 'Bulk regularisation results' },
            },
        },
        MANAGE_PERM,
        async (c) => {
            const body = await c.req.json();
            const adminId = c.get('adminId');
            const organizationId = await resolveOrgId(c);
            if (!organizationId) {
                return c.json({ error: 'Valid organization context is required (x-org-id header or organization_id)' }, 400);
            }

            const result = await new Promise((resolve, reject) => {
                regularisationClient.BulkRegularise(
                    {
                        organization_id: organizationId,
                        admin_id: adminId,
                        items: body.items,
                        confirmation_flag: body.confirmation_flag,
                    },
                    (err, resp) => (err ? reject(err) : resolve(resp))
                );
            });

            return c.json({ success: true, processed: result.processed, results: result.results });
        }
    );

    /* --------------------------------------------------------
       GET /attendance/penalties
       Penalized attendance incidents for Regularize & Cancel Penalties page.
    -------------------------------------------------------- */
    openapi(
        {
            method: 'get',
            path: '/attendance/penalties',
            tags: ['Attendance Regularisation'],
            summary: 'List penalized attendance incidents',
            parameters: [
                { name: 'from', in: 'query', schema: { type: 'string' } },
                { name: 'to', in: 'query', schema: { type: 'string' } },
                { name: 'status', in: 'query', schema: { type: 'string' } },
                { name: 'discrepancy', in: 'query', schema: { type: 'string' } },
                { name: 'department', in: 'query', schema: { type: 'string' } },
                { name: 'location', in: 'query', schema: { type: 'string' } },
                { name: 'search', in: 'query', schema: { type: 'string' } },
                { name: 'sort', in: 'query', schema: { type: 'string' } },
                { name: 'page', in: 'query', schema: { type: 'string' } },
                { name: 'pageSize', in: 'query', schema: { type: 'string' } },
            ],
            responses: { 200: { description: 'Penalty rows' } },
        },
        MANAGE_PERM,
        async (c) => {
            try {
                const organizationId = await resolveOrgId(c);
                if (!organizationId) return c.json({ error: 'Valid organization context required' }, 400);
                const q = c.req.query();
                console.log('[penalties] list start', { organizationId, status: q.status, from: q.from, to: q.to });
                const page = Math.max(1, parseInt(q.page || '1', 10));
                const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize || '10', 10)));
                const search = String(q.search || '').trim().toLowerCase();
                const statusFilter = String(q.status || 'PENALISED').toUpperCase();
                const discrepancies = String(q.discrepancy || '').split(',').map(s => s.trim()).filter(Boolean);
                const departments = String(q.department || '').split(',').map(s => s.trim()).filter(Boolean);
                const locations = String(q.location || '').split(',').map(s => s.trim()).filter(Boolean);
                const from = q.from ? new Date(q.from + 'T00:00:00') : null;
                const to = q.to ? new Date(q.to + 'T23:59:59.999') : null;
                const localDayKey = (d) => {
                    const x = new Date(d);
                    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
                };
                const sortRaw = String(q.sort || 'incidentDate:desc');
                const sort = sortRaw.includes(':') ? sortRaw.replace(':', '_') : sortRaw;

                const dateWhere = {};
                if (from || to) { dateWhere.date = {}; if (from) dateWhere.date.gte = from; if (to) dateWhere.date.lte = to; }

                // Regularisations in the window (small buffer: reg.date can differ from attendance.date)
                const regWindow = {};
                if (from) regWindow.gte = new Date(from.getTime() - 7 * 86400000);
                if (to) regWindow.lte = new Date(to.getTime() + 7 * 86400000);
                const regsInRange = await prisma.attendanceRegularisation.findMany({
                    where: { organizationId, deletedAt: null, ...(from || to ? { date: regWindow } : {}) },
                    select: { id: true, attendanceId: true, employeeId: true, date: true, status: true, type: true, createdAt: true },
                });

                let statusWhere;
                if (statusFilter === 'REGULARISED') {
                    const approvedIds = [...new Set(regsInRange.filter(r => r.status === 'APPROVED' && r.attendanceId).map(r => r.attendanceId))];
                    statusWhere = { OR: [{ status: 'REGULARISED' }, ...(approvedIds.length ? [{ id: { in: approvedIds } }] : [])] };
                } else if (statusFilter === 'CANCELLED') {
                    const rejectedIds = [...new Set(regsInRange.filter(r => (r.status === 'REJECTED' || r.status === 'CANCELLED') && r.attendanceId).map(r => r.attendanceId))];
                    statusWhere = { id: { in: rejectedIds } };
                } else if (statusFilter === 'ALL' || !statusFilter) {
                    const approvedIds = [...new Set(regsInRange.filter(r => r.status === 'APPROVED' && r.attendanceId).map(r => r.attendanceId))];
                    const rejectedIds = [...new Set(regsInRange.filter(r => (r.status === 'REJECTED' || r.status === 'CANCELLED') && r.attendanceId).map(r => r.attendanceId))];
                    statusWhere = {
                        OR: [
                            { isPenalized: true },
                            { status: 'REGULARISED' },
                            {
                                status: { notIn: ['HOLIDAY', 'WEEKLY_OFF', 'LEAVE'] },
                                OR: [
                                    { checkIn: null },
                                    { checkOut: null },
                                    { missingClockOut: true },
                                ],
                            },
                            ...(approvedIds.length ? [{ id: { in: approvedIds } }] : []),
                            ...(rejectedIds.length ? [{ id: { in: rejectedIds } }] : []),
                        ],
                    };
                } else {
                    statusWhere = {
                        OR: [
                            { isPenalized: true },
                            {
                                status: { notIn: ['HOLIDAY', 'WEEKLY_OFF', 'LEAVE'] },
                                OR: [
                                    { checkIn: null },
                                    { checkOut: null },
                                    { missingClockOut: true },
                                ],
                            },
                        ],
                    };
                }

                const where = { organizationId, deletedAt: null, ...dateWhere, ...statusWhere };

                const atts = await prisma.attendance.findMany({
                    where,
                    include: {
                        employee: {
                            select: { id: true, employeeCode: true, fullName: true, firstName: true, lastName: true, locationId: true, designation: { select: { name: true } }, location: { select: { name: true, city: true } }, departmentAssignments: { where: { deletedAt: null }, include: { department: { select: { name: true, parent: { select: { name: true } } } } } } }
                        }
                    },
                    orderBy: { date: 'desc' },
                    take: 500,
                });
                const attIds = atts.map(a => a.id);
                const empIds = [...new Set(atts.map(a => a.employeeId))];
                const regs = await prisma.attendanceRegularisation.findMany({
                    where: { organizationId, deletedAt: null, OR: [{ attendanceId: { in: attIds } }, { employeeId: { in: empIds } }] },
                    select: { id: true, attendanceId: true, employeeId: true, date: true, status: true, type: true, createdAt: true }
                });
                const regByAtt = new Map();
                const pendingByEmpDate = new Set();
                for (const r of regs) {
                    if (r.attendanceId) {
                        const prev = regByAtt.get(r.attendanceId);
                        const rCancel = r.status === 'REJECTED' || r.status === 'CANCELLED';
                        const pCancel = prev && (prev.status === 'REJECTED' || prev.status === 'CANCELLED');
                        if (!prev || rCancel || (!pCancel && new Date(r.createdAt) > new Date(prev.createdAt))) regByAtt.set(r.attendanceId, r);
                    }
                    if (r.status === 'PENDING') pendingByEmpDate.add(`${r.employeeId}::${localDayKey(r.date)}`);
                }

                const discrepancyFrom = (a) => {
                    const reason = String(a.penaltyReason || '').toUpperCase();
                    if (reason.includes('NO_ATTENDANCE') || a.status === 'ABSENT') return 'No attendance';
                    if (a.missingClockOut || (a.checkIn && !a.checkOut) || (!a.checkIn && a.checkOut)) return 'Missing attendance logs';
                    if (reason.includes('LATE') || a.status === 'LATE') return 'Late arrival';
                    if (reason.includes('EARLY')) return 'Early leaving';
                    if (reason.includes('WORK_HOURS') || reason.includes('SHORTAGE') || a.status === 'HALF_DAY') return 'Work hours shortage';
                    if (reason.includes('MISSING')) return 'Missing attendance logs';
                    return a.penaltyReason ? String(a.penaltyReason).replace(/_/g,' ').toLowerCase().replace(/\b\w/g,c=>c.toUpperCase()) : 'No attendance';
                };
                const statusFrom = (a) => {
                    const r = regByAtt.get(a.id);
                    if (r?.status === 'REJECTED' || r?.status === 'CANCELLED') return 'Cancelled';
                    if (r?.status === 'APPROVED' || a.status === 'REGULARISED') return 'Regularised';
                    return 'Penalised';
                };

                let rows = atts.map(a => {
                    const emp = a.employee || {};
                    const dept = emp.departmentAssignments?.[0]?.department;
                    const deptPath = dept?.parent?.name ? `${dept.parent.name} / ${dept.name}` : (dept?.name || '');
                    const incidentDate = a.date ? localDayKey(a.date) : '';
                    const penalizedOn = incidentDate; // schema has no penalizedAt; buffer-based calc can be added with policy lookup
                    const rowStatus = statusFrom(a);
                    const disc = discrepancyFrom(a);
                    return {
                        id: a.id,
                        employeeId: emp.employeeCode || a.employeeId,
                        employeeDbId: a.employeeId,
                        employeeName: emp.fullName || [emp.firstName, emp.lastName].filter(Boolean).join(' '),
                        designation: emp.designation?.name || '',
                        incidentDate,
                        penalizedOn,
                        status: rowStatus,
                        location: emp.location?.name || emp.location?.city || '',
                        department: deptPath,
                        discrepancy: disc,
                        hasPendingRegularisation: pendingByEmpDate.has(`${a.employeeId}::${incidentDate}`) || regByAtt.get(a.id)?.status === 'PENDING',
                    };
                }).filter(r => {
                    if (statusFilter && statusFilter !== 'ALL' && r.status.toUpperCase() !== statusFilter) return false;
                    if (discrepancies.length && !discrepancies.includes(r.discrepancy)) return false;
                    if (departments.length) {
                        const dept = String(r.department || '').toLowerCase().trim();
                        if (!dept) return false;
                        const ok = departments.some(d => {
                            const v = String(d || '').toLowerCase().trim();
                            return v && (dept === v || dept.startsWith(v + ' / '));
                        });
                        if (!ok) return false;
                    }
                    if (locations.length) {
                        const loc = String(r.location || '').toLowerCase().trim();
                        if (!loc) return false;
                        const ok = locations.some(l => {
                            const v = String(l || '').toLowerCase().trim();
                            return v && (loc === v || loc.includes(v) || v.includes(loc));
                        });
                        if (!ok) return false;
                    }
                    if (search) {
                        const hay = `${r.employeeId} ${r.employeeName}`.toLowerCase();
                        if (!hay.includes(search)) return false;
                    }
                    // Info banner: exclude already regularised or pending regularisation requests for incident
                    if (r.status === 'Regularised' && statusFilter === 'PENALISED') return false;
                    if (r.hasPendingRegularisation && statusFilter === 'PENALISED') return false;
                    return true;
                });

                const dir = sort.endsWith('_asc') ? 1 : -1;
                const key = sort.replace(/_asc|_desc/g,'');
                rows.sort((a,b) => {
                    const va = (a[key === 'incident_date' ? 'incidentDate' : key === 'penalized_on' ? 'penalizedOn' : key === 'employee_name' ? 'employeeName' : key === 'employee_id' ? 'employeeId' : key === 'department' ? 'department' : key === 'location' ? 'location' : 'incidentDate'] || '').toString().toLowerCase();
                    const vb = (b[key === 'incident_date' ? 'incidentDate' : key === 'penalized_on' ? 'penalizedOn' : key === 'employee_name' ? 'employeeName' : key === 'employee_id' ? 'employeeId' : key === 'department' ? 'department' : key === 'location' ? 'location' : 'incidentDate'] || '').toString().toLowerCase();
                    return va === vb ? 0 : va > vb ? dir : -dir;
                });

                const total = rows.length;
                const paged = rows.slice((page - 1) * pageSize, page * pageSize);
                return c.json({ rows: paged, total, page, pageSize });
            } catch (error) {
                console.error('[attendance-regularisation] GET /attendance/penalties error:', error?.stack || error);
                return c.json({ error: error?.message || 'Failed to list penalties', route: 'attendance/penalties' }, 500);
            }
        }
    );

    /* --------------------------------------------------------
       POST /attendance/penalties/regularize
    -------------------------------------------------------- */
    openapi(
        {
            method: 'post', path: '/attendance/penalties/regularize', tags: ['Attendance Regularisation'],
            summary: 'Regularize penalties',
            requestBody: { content: { 'application/json': { schema: { type:'object', required:['penaltyIds'], properties:{ penaltyIds:{type:'array',items:{type:'string'}}, remark:{type:'string'} } } } } },
            responses: { 200: { description: 'Regularized' } },
        },
        MANAGE_PERM,
        async (c) => {
            try {
                const organizationId = await resolveOrgId(c);
                if (!organizationId) return c.json({ error: 'Valid organization context required' }, 400);
                const adminId = c.get('adminId') || c.get('employeeId') || '';
                const body = await c.req.json().catch(()=>({}));
                const ids = Array.isArray(body.penaltyIds) ? body.penaltyIds.filter(Boolean) : [];
                if (!ids.length) return c.json({ error: 'penaltyIds required' }, 400);
                const atts = await prisma.attendance.findMany({ where: { id: { in: ids }, organizationId, deletedAt: null } });
                let processed = 0;
                for (const att of atts) {
                    const existing = await prisma.attendanceRegularisation.findFirst({ where: { attendanceId: att.id, deletedAt: null, status: { in: ['PENDING','APPROVED'] } } });
                    if (existing) {
                        if (existing.status === 'PENDING') {
                            await prisma.attendanceRegularisation.update({ where: { id: existing.id }, data: { status: 'APPROVED', updatedBy: adminId || null, history: Array.isArray(existing.history) ? [...existing.history, { at:new Date().toISOString(), action:'ADMIN_APPROVED', by:adminId, remark:body.remark||'' }] : [{ at:new Date().toISOString(), action:'ADMIN_APPROVED', by:adminId }] } });
                        }
                    } else {
                        await prisma.attendanceRegularisation.create({ data: { deletedAt: null, organizationId, attendanceId: att.id, employeeId: att.employeeId, date: att.date, type: 'EXEMPT_PENALTY', note: body.remark || 'Regularized by admin from penalties page', status: 'APPROVED', isBulkAction: true, createdBy: adminId || att.employeeId, updatedBy: adminId || null, originalAttendance: { status: att.status, checkIn: att.checkIn, checkOut: att.checkOut, isPenalized: att.isPenalized, penaltyDays: att.penaltyDays, penaltyReason: att.penaltyReason, penaltyType: att.penaltyType }, history: [{ at:new Date().toISOString(), action:'ADMIN_REGULARIZED', by:adminId, remark:body.remark||'' }] } });
                    }
                    await prisma.attendance.update({ where: { id: att.id }, data: { status: 'REGULARISED', isPenalized: false, penaltyDays: null, penaltyReason: null, penaltyType: null } });
                    processed++;
                }
                return c.json({ success: true, processed, message: `${processed} penalties regularised` });
            } catch (error) { return c.json({ error: error.message || 'Failed to regularize penalties' }, 500); }
        }
    );

    /* --------------------------------------------------------
       POST /attendance/penalties/cancel
    -------------------------------------------------------- */
    openapi(
        {
            method: 'post', path: '/attendance/penalties/cancel', tags: ['Attendance Regularisation'],
            summary: 'Cancel penalties',
            requestBody: { content: { 'application/json': { schema: { type:'object', required:['penaltyIds','reason'], properties:{ penaltyIds:{type:'array',items:{type:'string'}}, reason:{type:'string'} } } } } },
            responses: { 200: { description: 'Cancelled' } },
        },
        MANAGE_PERM,
        async (c) => {
            try {
                const organizationId = await resolveOrgId(c);
                if (!organizationId) return c.json({ error: 'Valid organization context required' }, 400);
                const adminId = c.get('adminId') || c.get('employeeId') || '';
                const body = await c.req.json().catch(()=>({}));
                const ids = Array.isArray(body.penaltyIds) ? body.penaltyIds.filter(Boolean) : [];
                const reason = String(body.reason || '').trim();
                if (!ids.length) return c.json({ error: 'penaltyIds required' }, 400);
                if (!reason) return c.json({ error: 'reason required' }, 400);
                const atts = await prisma.attendance.findMany({ where: { id: { in: ids }, organizationId, deletedAt: null } });
                let processed = 0;
                for (const att of atts) {
                    const existing = await prisma.attendanceRegularisation.findFirst({ where: { attendanceId: att.id, deletedAt: null, status: { in: ['PENDING','APPROVED'] } } });
                    if (existing) {
                        await prisma.attendanceRegularisation.update({ where: { id: existing.id }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: adminId || null, rejectReason: reason, updatedBy: adminId || null, history: Array.isArray(existing.history) ? [...existing.history, { at:new Date().toISOString(), action:'ADMIN_CANCELLED_PENALTY', by:adminId, reason }] : [{ at:new Date().toISOString(), action:'ADMIN_CANCELLED_PENALTY', by:adminId, reason }] } });
                    } else {
                        await prisma.attendanceRegularisation.create({ data: { deletedAt: null, organizationId, attendanceId: att.id, employeeId: att.employeeId, date: att.date, type: 'EXEMPT_PENALTY', note: reason, status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: adminId || null, rejectReason: reason, isBulkAction: true, createdBy: adminId || att.employeeId, updatedBy: adminId || null, originalAttendance: { status: att.status, isPenalized: att.isPenalized, penaltyDays: att.penaltyDays, penaltyReason: att.penaltyReason, penaltyType: att.penaltyType }, history: [{ at:new Date().toISOString(), action:'ADMIN_CANCELLED_PENALTY', by:adminId, reason }] } });
                    }
                    await prisma.attendance.update({ where: { id: att.id }, data: { isPenalized: false, penaltyDays: null, penaltyReason: null, penaltyType: null } });
                    processed++;
                }
                return c.json({ success: true, processed, message: `${processed} penalties cancelled` });
            } catch (error) { return c.json({ error: error.message || 'Failed to cancel penalties' }, 500); }
        }
    );
}
