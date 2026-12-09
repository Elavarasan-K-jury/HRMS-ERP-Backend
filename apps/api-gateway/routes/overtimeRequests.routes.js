// Overtime requests.
//
// Employee raises an overtime request (date range + hours/day + note + people to
// notify). Requests start PENDING and are approved/rejected from the approvals
// inbox. Notified employees receive an in-app notification when the request is
// raised.
//
//   POST   /attendance/overtime-requests
//   GET    /attendance/overtime-requests?from&to&status&employee_id
//   PATCH  /attendance/overtime-requests/:id/withdraw
//   PATCH  /attendance/overtime-requests/:id/approve
//   PATCH  /attendance/overtime-requests/:id/reject
import { prisma } from '@jury-hrms/db/client.js';
import { checkPermission } from '../middlewares/require_permission.js';
import { resolveTrustedOrganization } from '../utils/organization_context.js';

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const TIME_KEY = /^([01]\d|2[0-3]):([0-5]\d)$/;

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

function parseHours(value) {
    const raw = String(value || '').trim();
    if (!TIME_KEY.test(raw)) return null;
    const [h, m] = raw.split(':').map(Number);
    const minutes = h * 60 + m;
    if (minutes <= 0 || minutes > 24 * 60) return null;
    return { raw, minutes };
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

async function resolveEmployees(ids) {
    const unique = [...new Set((ids || []).filter((id) => id && OBJECT_ID.test(String(id))))];
    if (!unique.length) return new Map();
    const rows = await prisma.organizationEmployees.findMany({
        where: { id: { in: unique } },
        select: { id: true, fullName: true, employeeCode: true },
    });
    return new Map(rows.map((e) => [e.id, e]));
}

function serialize(row, employee) {
    const status = row.status || 'PENDING';
    const actorName = status === 'PENDING' || status === 'CANCELLED'
        ? (employee?.fullName || '')
        : 'Admin';
    return {
        id: row.id,
        employeeId: row.employeeId,
        employeeName: employee?.fullName || '',
        employeeCode: employee?.employeeCode || '',
        department: '',
        fromDate: iso(row.fromDate),
        toDate: iso(row.toDate),
        fromDateValue: row.fromDate ? dayKey(row.fromDate) : '',
        toDateValue: row.toDate ? dayKey(row.toDate) : '',
        hoursPerDay: row.hoursPerDay,
        note: row.note || '',
        notifyEmployeeIds: row.notifyEmployeeIds || [],
        status,
        remarks: row.remarks || '',
        actionBy: row.actionBy || '',
        actionAt: iso(row.actionAt),
        approvalChain: row.approvalChain || [],
        createdAt: iso(row.createdAt),
        lastActionBy: {
            name: actorName,
            date: iso(row.actionAt || row.updatedAt || row.createdAt),
        },
        nextApprover: status === 'PENDING' ? 'HR' : '',
    };
}

export default function registerOvertimeRequestsRoutes({ openapi }) {
    /* --------------------------------------------------------
       POST /attendance/overtime-requests
    -------------------------------------------------------- */
    openapi(
        {
            method: 'post',
            path: '/attendance/overtime-requests',
            tags: ['Attendance Overtime'],
            summary: 'Raise an overtime request',
            responses: { 201: { description: 'Created' }, 400: {}, 409: {} },
        },
        async (c) => {
            try {
                const body = await c.req.json().catch(() => ({}));
                const orgCtx = await resolveTrustedOrganization(c);
                if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);
                const organizationId = orgCtx.organizationId;

                const adminId = c.get('adminId');
                let employeeId = c.get('employeeId') || '';
                if (!employeeId) {
                    if (!adminId) return c.json({ error: 'Unauthorized' }, 401);
                    if (!(await checkPermission(adminId, 'attendance.manage'))) {
                        return c.json({ error: 'Insufficient permissions' }, 403);
                    }
                    employeeId = body.employee_id || '';
                }
                if (!OBJECT_ID.test(employeeId)) return c.json({ error: 'Valid employee_id is required' }, 400);

                const employee = await prisma.organizationEmployees.findFirst({
                    where: { id: employeeId, organizationId, deletedAt: null },
                    select: { id: true, fullName: true },
                });
                if (!employee) return c.json({ error: 'Employee not found in this organization' }, 404);

                const fromDate = parseDateKey(body.fromDate || body.from_date || body.start_date);
                const toDate = parseDateKey(body.toDate || body.to_date || body.end_date || body.fromDate || body.from_date);
                if (!fromDate) return c.json({ error: 'Valid from date (YYYY-MM-DD) is required' }, 400);
                if (!toDate) return c.json({ error: 'Valid to date (YYYY-MM-DD) is required' }, 400);
                if (toDate < fromDate) return c.json({ error: 'To date must be on or after the from date' }, 400);

                const hours = parseHours(body.hoursPerDay || body.hours_per_day || body.hours);
                if (!hours) return c.json({ error: 'Overtime hours must be a valid HH:MM between 00:01 and 24:00' }, 400);

                const note = String(body.note || body.reason || '').trim();
                const notifyEmployeeIds = [...new Set(
                    (Array.isArray(body.notifyEmployeeIds) ? body.notifyEmployeeIds : [])
                        .map((id) => String(id))
                        .filter((id) => OBJECT_ID.test(id))
                )];

                const overlap = await prisma.overtimeRequest.findFirst({
                    where: {
                        organizationId,
                        employeeId,
                        deletedAt: null,
                        status: { in: ['PENDING', 'APPROVED'] },
                        fromDate: { lte: toDate },
                        toDate: { gte: fromDate },
                    },
                    select: { id: true },
                });
                if (overlap) {
                    return c.json({ error: 'An overtime request already exists for the selected dates', existing_id: overlap.id }, 409);
                }

                const created = await prisma.overtimeRequest.create({
                    data: {
                        organizationId,
                        employeeId,
                        fromDate,
                        toDate,
                        hoursPerDay: hours.raw,
                        note: note || null,
                        notifyEmployeeIds,
                        status: 'PENDING',
                        approvalChain: [],
                        createdBy: employeeId,
                        deletedAt: null,
                    },
                });

                if (notifyEmployeeIds.length) {
                    const label = dayKey(fromDate) === dayKey(toDate) ? dayKey(fromDate) : `${dayKey(fromDate)} to ${dayKey(toDate)}`;
                    await prisma.notifications.createMany({
                        data: notifyEmployeeIds.map((recipientId) => ({
                            organizationId,
                            recipientId,
                            title: 'Overtime request',
                            message: `${employee.fullName || 'An employee'} raised an overtime request (${label}, ${hours.raw}/day).`,
                            type: 'OVERTIME',
                            entityId: created.id,
                        })),
                    }).catch((err) => console.warn('[overtime] notify failed:', err.message));
                }

                return c.json({ success: true, overtime_request: serialize(created, employee) }, 201);
            } catch (error) {
                console.error('[overtime] create failed:', error);
                return c.json({ error: error.message || 'Failed to create overtime request' }, 500);
            }
        }
    );

    /* --------------------------------------------------------
       GET /attendance/overtime-requests
       Employee: own requests. Admin: organization-wide (approvals inbox).
    -------------------------------------------------------- */
    openapi(
        {
            method: 'get',
            path: '/attendance/overtime-requests',
            tags: ['Attendance Overtime'],
            summary: 'List overtime requests',
            responses: { 200: {} },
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
                    const requested = c.req.query('employee_id') || '';
                    employeeId = OBJECT_ID.test(requested) ? requested : '';
                }

                const where = { organizationId, deletedAt: null };
                if (employeeId) where.employeeId = employeeId;
                const status = String(c.req.query('status') || '').toUpperCase();
                if (status) where.status = status;

                const fromDate = parseDateKey(c.req.query('from'));
                const toDate = parseDateKey(c.req.query('to'));
                if (fromDate) where.toDate = { ...(where.toDate || {}), gte: fromDate };
                if (toDate) where.fromDate = { ...(where.fromDate || {}), lte: toDate };

                const rows = await prisma.overtimeRequest.findMany({
                    where,
                    orderBy: { createdAt: 'desc' },
                    take: 500,
                });

                const employees = await resolveEmployees(rows.map((r) => r.employeeId));
                const items = rows.map((r) => serialize(r, employees.get(r.employeeId)));

                return c.json({ items, total: items.length, page: 1, pageSize: 10 });
            } catch (error) {
                console.error('[overtime] list failed:', error);
                return c.json({ error: error.message || 'Failed to list overtime requests' }, 500);
            }
        }
    );

    /* --------------------------------------------------------
       PATCH /attendance/overtime-requests/:id/withdraw
    -------------------------------------------------------- */
    openapi(
        {
            method: 'patch',
            path: '/attendance/overtime-requests/{id}/withdraw',
            tags: ['Attendance Overtime'],
            summary: 'Withdraw a pending overtime request',
            responses: { 200: {}, 400: {}, 404: {} },
        },
        async (c) => {
            try {
                const organizationId = await resolveOrgId(c);
                if (!organizationId) return c.json({ error: 'Could not resolve organization' }, 400);
                const id = c.req.param('id');
                if (!OBJECT_ID.test(id)) return c.json({ error: 'Invalid request id' }, 400);

                const employeeId = c.get('employeeId') || '';
                const row = await prisma.overtimeRequest.findFirst({
                    where: { id, organizationId, deletedAt: null },
                });
                if (!row) return c.json({ error: 'Overtime request not found' }, 404);
                if (employeeId && row.employeeId !== employeeId) {
                    return c.json({ error: 'You can only withdraw your own requests' }, 403);
                }
                if (String(row.status).toUpperCase() !== 'PENDING') {
                    return c.json({ error: 'Only pending requests can be withdrawn' }, 400);
                }

                const updated = await prisma.overtimeRequest.update({
                    where: { id },
                    data: { status: 'CANCELLED', actionBy: employeeId || null, actionAt: new Date() },
                });
                const employees = await resolveEmployees([updated.employeeId]);
                return c.json({ success: true, overtime_request: serialize(updated, employees.get(updated.employeeId)) });
            } catch (error) {
                console.error('[overtime] withdraw failed:', error);
                return c.json({ error: error.message || 'Failed to withdraw overtime request' }, 500);
            }
        }
    );

    /* --------------------------------------------------------
       PATCH /attendance/overtime-requests/:id/approve
       PATCH /attendance/overtime-requests/:id/reject
    -------------------------------------------------------- */
    const decide = (action) => async (c) => {
        try {
            const organizationId = await resolveOrgId(c);
            if (!organizationId) return c.json({ error: 'Could not resolve organization' }, 400);

            const adminId = c.get('adminId');
            if (!adminId) return c.json({ error: 'Unauthorized' }, 401);
            if (!(await checkPermission(adminId, 'attendance.manage'))) {
                return c.json({ error: 'Insufficient permissions' }, 403);
            }

            const id = c.req.param('id');
            if (!OBJECT_ID.test(id)) return c.json({ error: 'Invalid request id' }, 400);

            const body = await c.req.json().catch(() => ({}));
            const remarks = String(body.remarks || body.reason || '').trim();
            if (action === 'REJECTED' && !remarks) {
                return c.json({ error: 'A rejection reason is required' }, 400);
            }

            const row = await prisma.overtimeRequest.findFirst({
                where: { id, organizationId, deletedAt: null },
            });
            if (!row) return c.json({ error: 'Overtime request not found' }, 404);
            if (String(row.status).toUpperCase() !== 'PENDING') {
                return c.json({ error: 'This request has already been actioned' }, 400);
            }

            const chain = Array.isArray(row.approvalChain) ? row.approvalChain : [];
            const updated = await prisma.overtimeRequest.update({
                where: { id },
                data: {
                    status: action,
                    actionBy: adminId,
                    actionAt: new Date(),
                    remarks: remarks || null,
                    approvalChain: [...chain, { action, by: adminId, remarks, at: new Date().toISOString() }],
                },
            });
            const employees = await resolveEmployees([updated.employeeId]);
            return c.json({ success: true, overtime_request: serialize(updated, employees.get(updated.employeeId)) });
        } catch (error) {
            console.error(`[overtime] ${action.toLowerCase()} failed:`, error);
            return c.json({ error: error.message || `Failed to ${action.toLowerCase()} overtime request` }, 500);
        }
    };

    openapi(
        {
            method: 'patch',
            path: '/attendance/overtime-requests/{id}/approve',
            tags: ['Attendance Overtime'],
            summary: 'Approve an overtime request',
            responses: { 200: {}, 400: {}, 404: {} },
        },
        decide('APPROVED')
    );

    openapi(
        {
            method: 'patch',
            path: '/attendance/overtime-requests/{id}/reject',
            tags: ['Attendance Overtime'],
            summary: 'Reject an overtime request',
            responses: { 200: {}, 400: {}, 404: {} },
        },
        decide('REJECTED')
    );
}
