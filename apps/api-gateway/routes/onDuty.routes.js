// On-Duty (OD) requests.
//
// Employee portal: apply, list own, cancel own pending request.
// Admin/HR portal: list org requests, approve/reject (in addition to the
// generic approval inbox), cancel.
//
// Source of truth is the existing WorkdayRequests collection with
// type = ON_DUTY. Approvals use the generic approval service (entity type
// WORKDAY). When an approval completes, the attendance-regularisation service
// (subscribed to approval.instance.completed) writes the approved OD day back
// to Attendance. The direct admin approve/reject endpoints below perform the
// same write-back so HR can correct an OD request even when no WORKDAY
// approval flow is configured.
import { prisma } from '@jury-hrms/db/client.js';
import { grpc } from '@jury-hrms/proto';
import { approvalInstanceClient } from '../grpc/approval.client.js';
import { timeTrackingPolicyClient } from '../grpc/time_tracking_policy.client.js';
import { checkPermission } from '../middlewares/require_permission.js';
import { resolveTrustedOrganization } from '../utils/organization_context.js';

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const TIME_KEY = /^\d{2}:\d{2}$/;
const OBJECT_ID = /^[0-9a-fA-F]{24}$/;

const DURATIONS = new Set(['FULL_DAY', 'HALF_DAY', 'HOURLY']);
const HALF_DAY_SESSIONS = new Set(['FIRST_HALF', 'SECOND_HALF']);

function httpStatusForGrpc(code) {
    switch (code) {
        case grpc.status.INVALID_ARGUMENT: return 400;
        case grpc.status.NOT_FOUND: return 404;
        case grpc.status.ALREADY_EXISTS: return 409;
        case grpc.status.PERMISSION_DENIED: return 403;
        case grpc.status.FAILED_PRECONDITION: return 412;
        case grpc.status.UNAUTHENTICATED: return 401;
        default: return 500;
    }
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

function parseDateKey(value) {
    if (!value || !DATE_KEY.test(String(value))) return null;
    const d = new Date(`${value}T00:00:00`);
    return Number.isNaN(d.getTime()) ? null : d;
}

function parseTimeOn(dateKey, value) {
    if (!value) return null;
    const raw = String(value);
    if (TIME_KEY.test(raw)) {
        const d = new Date(`${dateKey}T${raw}:00`);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
}

function dayKey(date) {
    const d = new Date(date);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function localDayBounds(date) {
    const d = new Date(date);
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    return { start, end };
}

function serializeRequest(row) {
    const emp = row.employee || {};
    const dept = emp.departmentAssignments?.[0]?.department;
    return {
        id: row.id,
        organization_id: row.organizationId,
        employee_id: row.employeeId,
        employee_name: emp.fullName || '',
        employee_code: emp.employeeCode || '',
        designation_name: emp.designation?.name || '',
        department_name: dept?.parent?.name || dept?.name || '',
        type: row.type,
        start_date: row.startDate ? dayKey(row.startDate) : '',
        end_date: row.endDate ? dayKey(row.endDate) : (row.startDate ? dayKey(row.startDate) : ''),
        start_time: row.startTime ? new Date(row.startTime).toISOString() : '',
        end_time: row.endTime ? new Date(row.endTime).toISOString() : '',
        reason: row.reason || '',
        purpose: row.purpose || '',
        location: row.location || '',
        duration: row.duration || 'FULL_DAY',
        half_day_session: row.halfDaySession || '',
        partial_day_type: row.partialDayType || '',
        partial_minutes: row.partialMinutes ?? null,
        status: row.status,
        remarks: row.remarks || '',
        approved_at: row.approvedAt ? new Date(row.approvedAt).toISOString() : '',
        approved_by: row.approvedBy || '',
        attendance_id: row.attendanceId || '',
        created_at: row.createdAt ? new Date(row.createdAt).toISOString() : '',
        updated_at: row.updatedAt ? new Date(row.updatedAt).toISOString() : '',
    };
}

const REQUEST_INCLUDE = {
    employee: {
        include: {
            designation: { select: { name: true } },
            departmentAssignments: {
                where: { deletedAt: null },
                include: { department: { select: { name: true, parent: { select: { name: true } } } } },
                take: 1,
            },
        },
    },
};

function parseRemote(value) {
    let remote = value || {};
    if (typeof remote === 'string') {
        try { remote = JSON.parse(remote); } catch { remote = {}; }
    }
    return remote && typeof remote === 'object' ? remote : {};
}

async function resolvePolicy(organizationId, employeeId, dateKeyValue) {
    if (employeeId) {
        try {
            const resp = await new Promise((resolve, reject) => {
                timeTrackingPolicyClient.ResolveTimeTrackingPolicy(
                    {
                        organization_id: organizationId,
                        employee_id: employeeId,
                        date: dateKeyValue || '',
                    },
                    (err, res) => (err ? reject(err) : resolve(res))
                );
            });
            if (resp?.resolved === false) return {};
            const remote = parseRemote(resp?.policy?.remote_json);
            if (Object.keys(remote).length) return remote;
        } catch (e) {
            console.warn('[on-duty] policy resolve failed, using org default:', e.message);
        }
    }
    const ttp = await prisma.timeTrackingPolicies.findFirst({
        where: { organizationId, deletedAt: null, isDefault: true },
    });
    return parseRemote(ttp?.remoteConfig);
}

function addDays(date, days) {
    const d = new Date(date);
    d.setDate(d.getDate() + days);
    return d;
}

function startOfToday() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function hoursForRequest(duration, startTime, endTime) {
    if (duration === 'HOURLY') {
        if (startTime && endTime) {
            const mins = (new Date(endTime).getTime() - new Date(startTime).getTime()) / 60000;
            if (mins > 0) return Math.round((mins / 60) * 100) / 100;
        }
        return 1;
    }
    if (duration === 'HALF_DAY') return 4;
    return 8;
}

function windowForRequest(dateKeyValue, duration, startTime, endTime, halfDaySession) {
    if (duration === 'HOURLY' && startTime && endTime) return { checkIn: startTime, checkOut: endTime };
    if (duration === 'HALF_DAY') {
        if (halfDaySession === 'SECOND_HALF') {
            return { checkIn: new Date(`${dateKeyValue}T14:00:00`), checkOut: new Date(`${dateKeyValue}T18:00:00`) };
        }
        return { checkIn: new Date(`${dateKeyValue}T09:30:00`), checkOut: new Date(`${dateKeyValue}T13:30:00`) };
    }
    return { checkIn: new Date(`${dateKeyValue}T09:30:00`), checkOut: new Date(`${dateKeyValue}T17:30:00`) };
}

async function applyOnDutyToAttendance(req, approverId, remarks) {
    const start = new Date(req.startDate);
    const end = req.endDate ? new Date(req.endDate) : start;
    const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    const last = new Date(end.getFullYear(), end.getMonth(), end.getDate());
    const duration = String(req.duration || 'FULL_DAY').toUpperCase();
    const halfDaySession = String(req.halfDaySession || '').toUpperCase();
    const hours = hoursForRequest(duration, req.startTime, req.endTime);
    const attendanceIds = [];

    let guard = 0;
    while (cursor <= last && guard < 62) {
        guard += 1;
        const dateKeyValue = dayKey(cursor);
        const { start: dayStart, end: dayEnd } = localDayBounds(cursor);
        const existing = await prisma.attendance.findFirst({
            where: {
                deletedAt: null,
                organizationId: req.organizationId,
                employeeId: req.employeeId,
                date: { gte: dayStart, lt: dayEnd },
            },
        });

        const window = windowForRequest(dateKeyValue, duration, req.startTime, req.endTime, halfDaySession);
        const data = {
            mode: 'ON_DUTY',
            status: 'PRESENT',
            grossHours: hours,
            effectiveHours: hours,
            lateArrivalMinutes: 0,
            isPenalized: false,
            penaltyDays: null,
            penaltyReason: null,
            penaltyType: null,
            deletedAt: null,
        };
        if (!existing?.checkIn && window.checkIn) data.checkIn = window.checkIn;
        if (!existing?.checkOut && window.checkOut) data.checkOut = window.checkOut;

        let attendance;
        if (existing) {
            attendance = await prisma.attendance.update({ where: { id: existing.id }, data });
        } else {
            attendance = await prisma.attendance.create({
                data: {
                    organizationId: req.organizationId,
                    employeeId: req.employeeId,
                    date: dayStart,
                    ...data,
                },
            });
        }
        attendanceIds.push(attendance.id);
        cursor.setDate(cursor.getDate() + 1);
    }

    return attendanceIds;
}

async function markWorkdayApproved(req, approverId, remarks) {
    let attendanceIds = [];
    if (String(req.type || '').toUpperCase() === 'ON_DUTY') {
        attendanceIds = await applyOnDutyToAttendance(req, approverId, remarks);
    }
    const updated = await prisma.workdayRequests.update({
        where: { id: req.id },
        data: {
            status: 'APPROVED',
            approvedAt: new Date(),
            approvedBy: OBJECT_ID.test(String(approverId || '')) ? approverId : null,
            remarks: remarks || req.remarks || null,
            attendanceId: attendanceIds[0] || req.attendanceId || null,
        },
        include: REQUEST_INCLUDE,
    });
    return updated;
}

async function finalizeApprovalInstance(entityId, organizationId, actorId, action, remarks) {
    const instance = await prisma.approvalInstance.findFirst({
        where: { entityId, entityType: 'WORKDAY', organizationId },
    });
    if (!instance || instance.status === 'COMPLETED' || instance.status === 'REJECTED' || instance.status === 'CANCELLED') {
        return;
    }
    await prisma.approvalInstance.update({ where: { id: instance.id }, data: { status: action } });
    await prisma.approvalLogs.create({
        data: {
            approvalId: instance.id,
            organizationId,
            entityId,
            entityType: 'WORKDAY',
            level: instance.currentLevel,
            approverId: OBJECT_ID.test(String(actorId || '')) ? actorId : null,
            action: action === 'COMPLETED' ? 'APPROVED' : action,
            remarks: remarks || null,
        },
    }).catch(() => {});
}

export default function registerOnDutyRoutes({ openapi }) {
    /* --------------------------------------------------------
       POST /attendance/partial-day-requests
       Employee submits a partial day request (Late Arrival / Leave Early).
    -------------------------------------------------------- */
    openapi(
        {
            method: 'post',
            path: '/attendance/partial-day-requests',
            tags: ['Attendance Partial Day'],
            summary: 'Submit a Partial Day request',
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
                    if (!(await checkPermission(adminId, 'attendance.manage'))) return c.json({ error: 'Insufficient permissions' }, 403);
                    employeeId = body.employee_id || '';
                }
                if (!OBJECT_ID.test(employeeId)) return c.json({ error: 'Valid employee_id is required' }, 400);

                const employee = await prisma.organizationEmployees.findFirst({
                    where: { id: employeeId, organizationId, deletedAt: null },
                    select: { id: true },
                });
                if (!employee) return c.json({ error: 'Employee not found in this organization' }, 404);

                const dateKeyValue = body.date || body.start_date;
                const startDate = parseDateKey(dateKeyValue);
                if (!startDate) return c.json({ error: 'Valid date (YYYY-MM-DD) is required' }, 400);

                const typeRaw = String(body.type || body.partial_day_type || 'LATE_ARRIVAL').toUpperCase();
                const partialDayType = ['LATE_ARRIVAL', 'LEAVE_EARLY'].includes(typeRaw) ? typeRaw : null;
                if (!partialDayType) return c.json({ error: 'type must be LATE_ARRIVAL or LEAVE_EARLY' }, 400);

                const partialMinutes = Number(body.lateByMinutes ?? body.partial_minutes ?? body.minutes);
                if (!Number.isInteger(partialMinutes) || partialMinutes < 1 || partialMinutes > 720) {
                    return c.json({ error: 'lateByMinutes must be between 1 and 720' }, 400);
                }

                const reason = String(body.note || body.reason || '').trim();
                const policy = await resolvePolicy(organizationId, employeeId, dateKeyValue);
                if (policy.partialDayEnabled === false) return c.json({ error: 'Partial day requests are not enabled for this organization' }, 400);
                if (policy.partialDayCommentRequired === true && !reason) return c.json({ error: 'A note is required for partial day requests' }, 400);

                const today = startOfToday();
                if (policy.partialDayPastDatedAllowed === false && startDate < today) {
                    return c.json({ error: 'Back-dated partial day requests are not allowed' }, 400);
                }
                if (policy.partialDayAdvanceEnabled === true) {
                    const advanceDays = Math.max(0, Number(policy.partialDayAdvanceDays) || 0);
                    if (startDate > addDays(today, advanceDays)) {
                        return c.json({ error: `Partial day can be applied at most ${advanceDays} day(s) in advance` }, 400);
                    }
                }

                const overlap = await prisma.workdayRequests.findFirst({
                    where: {
                        deletedAt: null, organizationId, employeeId, type: 'PARTIAL_DAY',
                        status: { in: ['PENDING', 'APPROVED'] },
                        startDate,
                    },
                });
                if (overlap) return c.json({ error: 'A partial day request already exists for this date', existing_id: overlap.id }, 409);

                const created = await prisma.workdayRequests.create({
                    data: {
                        deletedAt: null,
                        organizationId,
                        employeeId,
                        type: 'PARTIAL_DAY',
                        startDate,
                        endDate: startDate,
                        reason: reason || null,
                        duration: 'FULL_DAY',
                        partialDayType,
                        partialMinutes,
                        status: 'PENDING',
                        approvalLevel: 1,
                    },
                    include: REQUEST_INCLUDE,
                });

                let approvalStarted = false;
                let approvalError = '';
                await new Promise((resolve) => {
                    approvalInstanceClient.StartApproval(
                        { organization_id: organizationId, entity_id: created.id, entity_type: 'WORKDAY', employee_id: employeeId },
                        (err) => {
                            if (err) { approvalError = err.message || 'Approval flow could not be started'; console.warn('[partial-day] StartApproval failed:', approvalError); }
                            else approvalStarted = true;
                            resolve();
                        }
                    );
                });

                return c.json({
                    success: true,
                    partial_day: serializeRequest(created),
                    approval_started: approvalStarted,
                    approval_error: approvalError || undefined,
                }, 201);
            } catch (error) {
                console.error('[partial-day] create failed:', error);
                return c.json({ error: error.message || 'Failed to create partial day request' }, httpStatusForGrpc(error.code) || 500);
            }
        }
    );

    /* --------------------------------------------------------
       POST /attendance/on-duty
       Employee submits an OD request (admin may submit on behalf).
    -------------------------------------------------------- */
    openapi(
        {
            method: 'post',
            path: '/attendance/on-duty',
            tags: ['Attendance On Duty'],
            summary: 'Submit an On-Duty request',
            responses: { 201: { description: 'Created' }, 400: {}, 409: {} },
        },
        async (c) => {
            try {
                const body = await c.req.json().catch(() => ({}));
                const organizationId = await resolveOrgId(c);
                if (!organizationId) {
                    return c.json({ error: 'Could not resolve organization' }, 400);
                }

                const adminId = c.get('adminId');
                let employeeId = c.get('employeeId') || '';
                if (!employeeId) {
                    if (!adminId) return c.json({ error: 'Unauthorized' }, 401);
                    if (!(await checkPermission(adminId, 'attendance.manage'))) {
                        return c.json({ error: 'Insufficient permissions' }, 403);
                    }
                    employeeId = body.employee_id || '';
                }
                if (!OBJECT_ID.test(employeeId)) {
                    return c.json({ error: 'Valid employee_id is required' }, 400);
                }

                const employee = await prisma.organizationEmployees.findFirst({
                    where: { id: employeeId, organizationId, deletedAt: null },
                    select: { id: true, fullName: true },
                });
                if (!employee) return c.json({ error: 'Employee not found in this organization' }, 404);

                const dateKeyValue = body.date || body.start_date;
                const startDate = parseDateKey(dateKeyValue);
                if (!startDate) return c.json({ error: 'Valid date (YYYY-MM-DD) is required' }, 400);

                const endDate = parseDateKey(body.end_date || dateKeyValue) || startDate;
                if (endDate < startDate) return c.json({ error: 'end_date cannot be before date' }, 400);
                const spanDays = Math.floor((endDate - startDate) / 86400000) + 1;
                if (spanDays > 31) return c.json({ error: 'An OD request cannot span more than 31 days' }, 400);
                if (String(body.duration || 'FULL_DAY').toUpperCase() === 'HOURLY' && spanDays !== 1) {
                    return c.json({ error: 'Hourly On-Duty requests must be for a single day' }, 400);
                }

                const duration = String(body.duration || 'FULL_DAY').toUpperCase();
                if (!DURATIONS.has(duration)) {
                    return c.json({ error: 'duration must be FULL_DAY, HALF_DAY or HOURLY' }, 400);
                }
                const halfDaySession = String(body.half_day_session || body.halfDaySession || '').toUpperCase();
                if (duration === 'HALF_DAY' && halfDaySession && !HALF_DAY_SESSIONS.has(halfDaySession)) {
                    return c.json({ error: 'half_day_session must be FIRST_HALF or SECOND_HALF' }, 400);
                }

                const startTime = parseTimeOn(dateKeyValue, body.start_time || body.startTime);
                const endTime = parseTimeOn(dateKeyValue, body.end_time || body.endTime);
                if (duration === 'HOURLY') {
                    if (!startTime || !endTime) return c.json({ error: 'start_time and end_time are required for hourly OD' }, 400);
                    if (endTime <= startTime) return c.json({ error: 'end_time must be after start_time' }, 400);
                }

                const reason = String(body.reason || '').trim();
                const purpose = String(body.purpose || '').trim();
                const location = String(body.location || '').trim();

                const policy = await resolvePolicy(organizationId, employeeId, dateKeyValue);
                if (policy.onDuty !== true) {
                    return c.json({ error: 'On-Duty is not enabled for this organization' }, 400);
                }
                if (duration === 'HALF_DAY' && policy.onDutyHalfDay === false) {
                    return c.json({ error: 'Half-day On-Duty is not enabled for this organization' }, 400);
                }
                if (duration === 'HOURLY' && policy.onDutyHourly === false) {
                    return c.json({ error: 'Hourly On-Duty is not enabled for this organization' }, 400);
                }
                if (policy.onDutyReasonRequired === true && !reason) {
                    return c.json({ error: 'A reason is required for On-Duty requests' }, 400);
                }

                const today = startOfToday();
                if (policy.onDutyPastDateEnabled === false && startDate < today) {
                    return c.json({ error: 'Back-dated On-Duty requests are not allowed' }, 400);
                }
                if (policy.onDutyApplicationWindowEnabled === true) {
                    const windowDays = Math.max(0, Number(policy.onDutyApplicationWindowDays) || 0);
                    if (startDate > addDays(today, windowDays)) {
                        return c.json({ error: `On-Duty can be applied at most ${windowDays} day(s) in advance` }, 400);
                    }
                }
                if (policy.onDutyPriorNoticeEnabled === true) {
                    const noticeDays = Math.max(0, Number(policy.onDutyPriorNoticeDays) || 0);
                    if (startDate < addDays(today, noticeDays)) {
                        return c.json({ error: `On-Duty requires ${noticeDays} day(s) prior notice` }, 400);
                    }
                }

                const overlap = await prisma.workdayRequests.findFirst({
                    where: {
                        deletedAt: null,
                        organizationId,
                        employeeId,
                        type: 'ON_DUTY',
                        status: { in: ['PENDING', 'APPROVED'] },
                        startDate: { lte: endDate },
                        OR: [{ endDate: null, startDate: { gte: startDate } }, { endDate: { gte: startDate } }],
                    },
                });
                if (overlap) {
                    return c.json({ error: 'An On-Duty request already exists for this date', existing_id: overlap.id }, 409);
                }

                const { start: rangeStart } = localDayBounds(startDate);
                const { end: rangeEnd } = localDayBounds(endDate);
                const approvedLeave = await prisma.leaveRequests.findFirst({
                    where: {
                        deletedAt: null,
                        organizationId,
                        employeeId,
                        status: 'APPROVED',
                        startDate: { lt: rangeEnd },
                        endDate: { gte: rangeStart },
                    },
                });
                if (approvedLeave) {
                    return c.json({ error: 'An approved leave already exists for this date' }, 409);
                }

                const created = await prisma.workdayRequests.create({
                    data: {
                        deletedAt: null,
                        organizationId,
                        employeeId,
                        type: 'ON_DUTY',
                        startDate,
                        endDate,
                        startTime: startTime || null,
                        endTime: endTime || null,
                        reason: reason || null,
                        purpose: purpose || null,
                        location: location || null,
                        duration,
                        halfDaySession: halfDaySession || null,
                        status: 'PENDING',
                        approvalLevel: 1,
                    },
                    include: REQUEST_INCLUDE,
                });

                let approvalStarted = false;
                let approvalError = '';
                await new Promise((resolve) => {
                    approvalInstanceClient.StartApproval(
                        {
                            organization_id: organizationId,
                            entity_id: created.id,
                            entity_type: 'WORKDAY',
                            employee_id: employeeId,
                        },
                        (err, resp) => {
                            if (err) {
                                approvalError = err.message || 'Approval flow could not be started';
                                console.warn('[on-duty] StartApproval failed:', approvalError);
                            } else {
                                approvalStarted = true;
                                console.debug('[on-duty] Approval started', resp?.approval?.id || '');
                            }
                            resolve();
                        }
                    );
                });

                return c.json(
                    {
                        success: true,
                        on_duty: {
                            ...serializeRequest(created),
                            duration,
                            half_day_session: halfDaySession || null,
                        },
                        approval_started: approvalStarted,
                        approval_error: approvalError || undefined,
                    },
                    201
                );
            } catch (error) {
                console.error('[on-duty] create failed:', error);
                return c.json({ error: error.message || 'Failed to create On-Duty request' }, httpStatusForGrpc(error.code) || 500);
            }
        }
    );

    /* --------------------------------------------------------
       GET /attendance/on-duty
       Employee: own requests. Admin: org requests (filters supported).
    -------------------------------------------------------- */
    openapi(
        {
            method: 'get',
            path: '/attendance/on-duty',
            tags: ['Attendance On Duty'],
            summary: 'List On-Duty requests',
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

                const status = String(c.req.query('status') || '').toUpperCase();
                const from = c.req.query('from') || c.req.query('date_from');
                const to = c.req.query('to') || c.req.query('date_to');
                const requestedType = String(c.req.query('type') || 'ON_DUTY').toUpperCase();
                const typeFilter = requestedType === 'PARTIAL_DAY' ? 'PARTIAL_DAY' : 'ON_DUTY';
                const where = { deletedAt: null, organizationId, type: typeFilter };
                if (employeeId) {
                    if (!OBJECT_ID.test(employeeId)) return c.json({ error: 'Invalid employee_id' }, 400);
                    where.employeeId = employeeId;
                }
                if (['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'].includes(status)) where.status = status;
                if (from || to) {
                    where.startDate = {};
                    if (from) {
                        const f = parseDateKey(from);
                        if (f) where.startDate.gte = f;
                    }
                    if (to) {
                        const t = parseDateKey(to);
                        if (t) where.startDate.lte = t;
                    }
                }

                const rows = await prisma.workdayRequests.findMany({
                    where,
                    include: REQUEST_INCLUDE,
                    orderBy: { createdAt: 'desc' },
                    take: Math.min(500, Math.max(1, Number(c.req.query('limit')) || 200)),
                });

                return c.json({ success: true, on_duty_requests: rows.map(serializeRequest) });
            } catch (error) {
                console.error('[on-duty] list failed:', error);
                return c.json({ error: error.message || 'Failed to list On-Duty requests' }, 500);
            }
        }
    );

    /* --------------------------------------------------------
       GET /attendance/on-duty/:id
    -------------------------------------------------------- */
    openapi(
        {
            method: 'get',
            path: '/attendance/on-duty/{id}',
            tags: ['Attendance On Duty'],
            summary: 'Get an On-Duty request',
            responses: { 200: {}, 404: {} },
        },
        async (c) => {
            const id = c.req.param('id');
            if (!OBJECT_ID.test(id)) return c.json({ error: 'Invalid id' }, 400);
            const organizationId = await resolveOrgId(c);
            if (!organizationId) return c.json({ error: 'Could not resolve organization' }, 400);
            const ownEmployeeId = c.get('employeeId');
            const adminId = c.get('adminId');
            const row = await prisma.workdayRequests.findFirst({
                where: { id, organizationId, type: { in: ['ON_DUTY', 'PARTIAL_DAY'] }, deletedAt: null },
                include: REQUEST_INCLUDE,
            });
            if (!row) return c.json({ error: 'On-Duty request not found' }, 404);
            if (ownEmployeeId && row.employeeId !== ownEmployeeId) {
                return c.json({ error: 'Access denied' }, 403);
            }
            if (!ownEmployeeId && !adminId) return c.json({ error: 'Unauthorized' }, 401);
            if (!ownEmployeeId && adminId) {
                const canView = (await checkPermission(adminId, 'attendance.view')) || (await checkPermission(adminId, 'attendance.manage'));
                if (!canView) return c.json({ error: 'Insufficient permissions' }, 403);
            }
            return c.json({ success: true, on_duty: serializeRequest(row) });
        }
    );

    /* --------------------------------------------------------
       POST /attendance/on-duty/:id/cancel
       Employee cancels own PENDING request (admin can cancel any).
    -------------------------------------------------------- */
    openapi(
        {
            method: 'post',
            path: '/attendance/on-duty/{id}/cancel',
            tags: ['Attendance On Duty'],
            summary: 'Cancel an On-Duty request',
            responses: { 200: {}, 404: {}, 409: {} },
        },
        async (c) => {
            const id = c.req.param('id');
            if (!OBJECT_ID.test(id)) return c.json({ error: 'Invalid id' }, 400);
            const organizationId = await resolveOrgId(c);
            if (!organizationId) return c.json({ error: 'Could not resolve organization' }, 400);
            const body = await c.req.json().catch(() => ({}));
            const ownEmployeeId = c.get('employeeId');
            const adminId = c.get('adminId');
            const row = await prisma.workdayRequests.findFirst({
                where: { id, organizationId, type: { in: ['ON_DUTY', 'PARTIAL_DAY'] }, deletedAt: null },
            });
            if (!row) return c.json({ error: 'On-Duty request not found' }, 404);
            if (ownEmployeeId && row.employeeId !== ownEmployeeId) {
                return c.json({ error: 'Access denied' }, 403);
            }
            if (!ownEmployeeId && !adminId) return c.json({ error: 'Unauthorized' }, 401);
            if (!ownEmployeeId && adminId && !(await checkPermission(adminId, 'attendance.manage'))) {
                return c.json({ error: 'Insufficient permissions' }, 403);
            }
            if (row.status !== 'PENDING') {
                return c.json({ error: `Only pending requests can be cancelled (current: ${row.status})` }, 409);
            }
            const updated = await prisma.workdayRequests.update({
                where: { id },
                data: { status: 'CANCELLED', remarks: body.reason || row.remarks || null },
                include: REQUEST_INCLUDE,
            });
            await finalizeApprovalInstance(id, organizationId, ownEmployeeId || adminId, 'CANCELLED', body.reason || 'Cancelled');
            return c.json({ success: true, on_duty: serializeRequest(updated) });
        }
    );

    /* --------------------------------------------------------
       POST /attendance/on-duty/:id/approve
       HR/Admin direct approval (also applies the OD day to attendance).
    -------------------------------------------------------- */
    openapi(
        {
            method: 'post',
            path: '/attendance/on-duty/{id}/approve',
            tags: ['Attendance On Duty'],
            summary: 'Approve an On-Duty request',
            responses: { 200: {}, 403: {}, 404: {}, 409: {} },
        },
        async (c) => {
            const adminId = c.get('adminId');
            if (!adminId) return c.json({ error: 'Admin access required' }, 403);
            if (!(await checkPermission(adminId, 'attendance.manage'))) {
                return c.json({ error: 'Insufficient permissions' }, 403);
            }
            const id = c.req.param('id');
            if (!OBJECT_ID.test(id)) return c.json({ error: 'Invalid id' }, 400);
            const organizationId = await resolveOrgId(c);
            if (!organizationId) return c.json({ error: 'Could not resolve organization' }, 400);
            const body = await c.req.json().catch(() => ({}));
            const row = await prisma.workdayRequests.findFirst({
                where: { id, organizationId, type: { in: ['ON_DUTY', 'PARTIAL_DAY'] }, deletedAt: null },
            });
            if (!row) return c.json({ error: 'On-Duty request not found' }, 404);
            if (row.status === 'APPROVED') {
                return c.json({ success: true, already_approved: true, on_duty: serializeRequest(row) });
            }
            if (row.status !== 'PENDING') {
                return c.json({ error: `Cannot approve a ${row.status} request` }, 409);
            }
            const updated = await markWorkdayApproved(row, adminId, body.remarks || '');
            await finalizeApprovalInstance(id, organizationId, adminId, 'COMPLETED', body.remarks || 'Approved');
            return c.json({ success: true, on_duty: serializeRequest(updated) });
        }
    );

    /* --------------------------------------------------------
       POST /attendance/on-duty/:id/reject
    -------------------------------------------------------- */
    openapi(
        {
            method: 'post',
            path: '/attendance/on-duty/{id}/reject',
            tags: ['Attendance On Duty'],
            summary: 'Reject an On-Duty request',
            responses: { 200: {}, 403: {}, 404: {}, 409: {} },
        },
        async (c) => {
            const adminId = c.get('adminId');
            if (!adminId) return c.json({ error: 'Admin access required' }, 403);
            if (!(await checkPermission(adminId, 'attendance.manage'))) {
                return c.json({ error: 'Insufficient permissions' }, 403);
            }
            const id = c.req.param('id');
            if (!OBJECT_ID.test(id)) return c.json({ error: 'Invalid id' }, 400);
            const organizationId = await resolveOrgId(c);
            if (!organizationId) return c.json({ error: 'Could not resolve organization' }, 400);
            const body = await c.req.json().catch(() => ({}));
            const row = await prisma.workdayRequests.findFirst({
                where: { id, organizationId, type: { in: ['ON_DUTY', 'PARTIAL_DAY'] }, deletedAt: null },
            });
            if (!row) return c.json({ error: 'On-Duty request not found' }, 404);
            if (row.status !== 'PENDING') {
                return c.json({ error: `Cannot reject a ${row.status} request` }, 409);
            }
            const updated = await prisma.workdayRequests.update({
                where: { id },
                data: {
                    status: 'REJECTED',
                    approvedAt: new Date(),
                    approvedBy: adminId,
                    remarks: body.remarks || 'Rejected',
                },
                include: REQUEST_INCLUDE,
            });
            await finalizeApprovalInstance(id, organizationId, adminId, 'REJECTED', body.remarks || 'Rejected');
            return c.json({ success: true, on_duty: serializeRequest(updated) });
        }
    );

    /* --------------------------------------------------------
       GET /attendance/my-penalization-policy
       Effective penalization policy for the signed-in employee
       (assigned policy, else the active organization default).
    -------------------------------------------------------- */
    openapi(
        {
            method: 'get',
            path: '/attendance/my-penalization-policy',
            tags: ['Attendance Penalization Policy'],
            summary: 'Get the effective penalization policy for the employee',
            responses: { 200: { description: 'OK' } },
        },
        async (c) => {
            try {
                const organizationId = await resolveOrgId(c);
                if (!organizationId) return c.json({ error: 'Could not resolve organization' }, 400);

                const ownEmployeeId = c.get('employeeId') || '';
                const adminId = c.get('adminId');
                const employeeId = ownEmployeeId || c.req.query('employee_id') || '';
                if (!OBJECT_ID.test(String(employeeId))) return c.json({ error: 'Valid employee_id is required' }, 400);
                if (!ownEmployeeId && adminId) {
                    const canView = (await checkPermission(adminId, 'attendance.view')) || (await checkPermission(adminId, 'attendance.manage'));
                    if (!canView) return c.json({ error: 'Insufficient permissions' }, 403);
                }

                const { start: dayStart, end: dayEnd } = localDayBounds(new Date());
                const assignment = await prisma.penalizationPolicyAssignments.findFirst({
                    where: {
                        organizationId,
                        employeeId,
                        deletedAt: null,
                        effectiveFrom: { lt: dayEnd },
                        OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayStart } }],
                    },
                    orderBy: { effectiveFrom: 'desc' },
                    include: { policy: true },
                });

                let policy = assignment?.policy;
                if (!policy || policy.deletedAt || policy.status !== 'ACTIVE') {
                    policy = await prisma.penalizationPolicies.findFirst({
                        where: { organizationId, isDefault: true, deletedAt: null, status: 'ACTIVE' },
                    });
                }
                if (!policy) {
                    return c.json({ success: true, policy: null, message: 'No active penalization policy configured' });
                }

                return c.json({
                    success: true,
                    policy: {
                        id: policy.id,
                        name: policy.name,
                        description: policy.description || '',
                        status: policy.status,
                        is_default: !!policy.isDefault,
                        effective_from: policy.effectiveFrom ? dayKey(policy.effectiveFrom) : '',
                        deduction_mode: policy.deductionMode || 'LOSS_OF_PAY',
                        buffer_days: Number(policy.bufferDays || 0),
                        reasons: policy.reasons || [],
                        rules: policy.rules && typeof policy.rules === 'object' ? policy.rules : {},
                    },
                    source: assignment ? 'ASSIGNMENT' : 'DEFAULT',
                });
            } catch (error) {
                console.error('[my-penalization-policy] failed:', error);
                return c.json({ error: error.message || 'Failed to load penalization policy' }, 500);
            }
        }
    );
}
