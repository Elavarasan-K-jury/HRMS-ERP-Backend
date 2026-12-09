import { grpc, loadProto } from "@jury-hrms/proto";
import { prisma, checkDbConnection } from "@jury-hrms/db/client.js";
import { subscribe } from '@jury-hrms/redis';
import dotenv from 'dotenv';
dotenv.config();

const PORT = Number(process.env.REGULARISATION_SERVICE_PORT || 5073);
const proto = loadProto("attendance_regularisation");

function parseDate(d) {
    if (!d) return null;
    const t = new Date(d);
    return isNaN(t) ? null : t;
}

function localDayKey(d) {
    const dt = new Date(d);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function isFutureDate(d) {
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const target = new Date(d);
    target.setHours(0, 0, 0, 0);
    // Strictly future (tomorrow+); today is allowed
    return target > now;
}

function mapReg(r) {
    const emp = r.employee || null;
    const employeeName = emp?.fullName || [emp?.firstName, emp?.lastName].filter(Boolean).join(' ').trim() || '';
    return {
        id: r.id,
        organization_id: r.organizationId,
        attendance_id: r.attendanceId,
        employee_id: r.employeeId,
        employee_name: employeeName,
        employee_code: emp?.employeeCode || '',
        date: r.date ? localDayKey(r.date) : '',
        type: r.type,
        requested_in_time: r.requestedInTime?.toISOString() || '',
        requested_out_time: r.requestedOutTime?.toISOString() || '',
        note: r.note || '',
        status: r.status,
        approval_instance_id: r.approvalInstanceId || '',
        is_bulk_action: r.isBulkAction,
        created_by: r.createdBy,
        created_at: r.createdAt?.toISOString() || '',
        updated_at: r.updatedAt?.toISOString() || '',
        reject_reason: r.rejectReason || '',
        original_attendance_json: r.originalAttendance ? JSON.stringify(r.originalAttendance) : '',
        potential_penalty_json: r.potentialPenalty ? JSON.stringify(r.potentialPenalty) : '',
        history_json: Array.isArray(r.history) ? JSON.stringify(r.history) : (r.history ? JSON.stringify(r.history) : '[]'),
    };
}

/* ============================================================
   HELPER: fetch the employee's attendance policy
============================================================ */
async function getAttendancePolicy(organizationId) {
    return prisma.attendancePolicies.findFirst({
        where: { deletedAt: null, organizationId, isActive: true },
        orderBy: { createdAt: 'desc' },
    });
}

function getMonthRange(date = new Date()) {
    return {
        periodStart: new Date(date.getFullYear(), date.getMonth(), 1),
        periodEnd: new Date(date.getFullYear(), date.getMonth() + 1, 0, 23, 59, 59, 999),
    };
}

function pushHistory(reg, entry) {
    const history = Array.isArray(reg.history) ? reg.history : [];
    history.push({ at: new Date().toISOString(), ...entry });
    return history;
}

async function getAssignedPenalizationPolicy(organizationId, employeeId, date) {
    return prisma.penalizationPolicyAssignments.findFirst({
        where: { organizationId, employeeId, deletedAt: null, effectiveFrom: { lte: date }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: date } }] },
        orderBy: { effectiveFrom: 'desc' }, include: { policy: true }
    });
}

function computePotentialPenalty(attendance, policy) {
    if (!policy || policy.status !== 'ACTIVE') return { applicable: false, reason: 'NO_ACTIVE_POLICY' };
    const rules = policy.rules && typeof policy.rules === 'object' ? policy.rules : {};
    const status = String(attendance?.status || '').toUpperCase();
    let applicable = false, days = 0, reason = '';
    if ((status === 'ABSENT' || status === 'PENDING') && rules.NO_ATTENDANCE?.enabled) { applicable = true; days = Number(rules.NO_ATTENDANCE.deductDays)||1; reason='NO_ATTENDANCE'; }
    if (!applicable && status === 'LATE' && rules.LATE_ARRIVAL?.enabled) { applicable = true; days = Number(rules.LATE_ARRIVAL.deductDays)||0.5; reason='LATE_ARRIVAL'; }
    if (!applicable && (status === 'HALF_DAY' || status === 'LATE') && rules.WORK_HOURS_SHORTAGE?.enabled) { applicable = true; days = Number(rules.WORK_HOURS_SHORTAGE.deductDays)||0.5; reason='WORK_HOURS_SHORTAGE'; }
    return { applicable, days, reason, deductionMode: policy.deductionMode || 'LOSS_OF_PAY', policyId: policy.id, policyName: policy.name };
}

async function buildOriginalAttendanceSnapshot(attendance) {
    return {
        attendance_id: attendance.id,
        date: attendance.date ? localDayKey(attendance.date) : '',
        status: attendance.status,
        check_in: attendance.checkIn?.toISOString?.() || '',
        check_out: attendance.checkOut?.toISOString?.() || '',
        is_penalized: !!attendance.isPenalized,
        penalty_days: attendance.penaltyDays ?? null,
        penalty_reason: attendance.penaltyReason ?? null,
        penalty_type: attendance.penaltyType ?? null,
    };
}

/* ============================================================
   MAIN IMPLEMENTATION
============================================================ */
const impl = {

    /* --------------------------------------------------------
       CreateRegularisation
       Employee submits a regularisation → creates ApprovalInstance
    -------------------------------------------------------- */
    CreateRegularisation: async (call, cb) => {
        try {
            const { organization_id, employee_id, attendance_id, date, type, requested_in_time, requested_out_time, note } = call.request;

            if (!organization_id || !employee_id) {
                return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'organization_id and employee_id required' });
            }
            if (!type || !['ADJUST_LOGS', 'EXEMPT_PENALTY'].includes(type)) {
                return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'type must be ADJUST_LOGS or EXEMPT_PENALTY' });
            }
            if (!note || !note.trim()) {
                return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'note is required' });
            }

            // Validate type-specific fields
            if (type === 'ADJUST_LOGS') {
                if (!requested_in_time || !requested_out_time) {
                    return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'requested_in_time and requested_out_time are required for ADJUST_LOGS' });
                }
            }

            // Validate against attendance policy
            const policy = await getAttendancePolicy(organization_id);
            if (policy && !policy.allowRegularisation) {
                return cb({ code: grpc.status.FAILED_PRECONDITION, message: 'Regularisation is not enabled for your organisation' });
            }
            if (policy && policy.regularisationMode !== 'BOTH') {
                if (policy.regularisationMode === 'ADJUST_LOGS' && type === 'EXEMPT_PENALTY') {
                    return cb({ code: grpc.status.FAILED_PRECONDITION, message: 'Exempt penalty mode is not enabled for your organisation' });
                }
                if (policy.regularisationMode === 'EXEMPT_PENALTY' && type === 'ADJUST_LOGS') {
                    return cb({ code: grpc.status.FAILED_PRECONDITION, message: 'Adjust logs mode is not enabled for your organisation' });
                }
            }

            // Find the attendance record first so regDate can fall back to attendance.date
            let attendance = null;
            if (attendance_id) {
                attendance = await prisma.attendance.findFirst({
                    where: { deletedAt: null, id: attendance_id },
                });
            }
            let regDate = parseDate(date);
            if (!regDate && attendance) {
                regDate = new Date(attendance.date);
            }
            if (!regDate) regDate = new Date();

            // Reject future-dated regularisation (tomorrow or later)
            if (isFutureDate(regDate)) {
                return cb({ code: grpc.status.FAILED_PRECONDITION, message: 'Cannot regularise a future date' });
            }

            // Check window limit
            if (policy && policy.regularisationWindowDays) {
                const cutoff = new Date();
                cutoff.setDate(cutoff.getDate() - policy.regularisationWindowDays);
                cutoff.setHours(0, 0, 0, 0);
                const regDay = new Date(regDate);
                regDay.setHours(0, 0, 0, 0);
                if (regDay < cutoff) {
                    return cb({ code: grpc.status.FAILED_PRECONDITION, message: `Cannot regularise beyond ${policy.regularisationWindowDays} days` });
                }
            }

            // Count-per-period cap. Prefer TTP config; fallback to attendance policy.
            {
                let maxRequests = policy?.maxRegularisationRequests != null ? policy.maxRegularisationRequests : 3;
                let period = (policy?.regularisationPeriod || 'MONTHLY').toUpperCase();
                let hasLimit = true;
                try {
                    const ttp = await prisma.timeTrackingPolicies.findFirst({ where: { organizationId: organization_id, deletedAt: null, isDefault: true } });
                    const cfg = ttp?.regularisationConfig && typeof ttp.regularisationConfig === 'object' ? ttp.regularisationConfig : {};
                    hasLimit = cfg.attendanceRegularisationFrequencyEnabled === true;
                    if (cfg.attendanceRegularisationFrequency) period = String(cfg.attendanceRegularisationFrequency).toUpperCase();
                    if (hasLimit) maxRequests = Math.max(0, Number(cfg.attendanceRegularisationTimes) || 0);
                } catch {}

                if (hasLimit) {
                    const bucket = regDate || new Date();
                    let periodStart;
                    let periodEnd;
                    let periodLabel = 'month';
                    if (period === 'WEEK' || period === 'WEEKLY') {
                        const day = bucket.getDay();
                        const diff = (day + 6) % 7;
                        periodStart = new Date(bucket); periodStart.setDate(bucket.getDate() - diff); periodStart.setHours(0,0,0,0);
                        periodEnd = new Date(periodStart); periodEnd.setDate(periodStart.getDate() + 7); periodEnd.setHours(0,0,0,0);
                        periodLabel = 'week';
                    } else if (period === 'YEAR' || period === 'YEARLY') {
                        periodStart = new Date(bucket.getFullYear(), 0, 1);
                        periodEnd = new Date(bucket.getFullYear() + 1, 0, 1);
                        periodLabel = 'year';
                    } else {
                        periodStart = new Date(bucket.getFullYear(), bucket.getMonth(), 1);
                        periodEnd = new Date(bucket.getFullYear(), bucket.getMonth() + 1, 1);
                        periodLabel = 'month';
                    }
                    const usedCount = await prisma.attendanceRegularisation.count({
                        where: {
                            deletedAt: null,
                            organizationId: organization_id,
                            employeeId: employee_id,
                            status: { in: ['PENDING', 'APPROVED'] },
                            date: { gte: periodStart, lt: periodEnd },
                        },
                    });
                    if (usedCount >= maxRequests) {
                        return cb({
                            code: grpc.status.FAILED_PRECONDITION,
                            message: `${maxRequests} regularization(s) already done for this ${periodLabel}. You cannot submit more this ${periodLabel}.`,
                        });
                    }
                }
            }

            if (!attendance) {
                // Find by employee + date
                const dayStart = new Date(regDate);
                dayStart.setHours(0, 0, 0, 0);
                const dayEnd = new Date(regDate);
                dayEnd.setHours(23, 59, 59, 999);
                attendance = await prisma.attendance.findFirst({
                    where: { deletedAt: null,
                        employeeId: employee_id,
                        date: { gte: dayStart, lte: dayEnd },
                    },
                });
            }
            if (!attendance) {
                return cb({ code: grpc.status.NOT_FOUND, message: 'No attendance record found for this employee on this date' });
            }

            // Duplicate rule: one pending request per distinct time pair on the
            // same attendance. Several punch sessions on one day are valid
            // separate adjustment rows, so only an identical pending pair is
            // rejected (a plain re-submit / double-tap stays idempotent).
            const pendingRows = await prisma.attendanceRegularisation.findMany({
                where: {
                    attendanceId: attendance.id,
                    status: 'PENDING',
                    deletedAt: null,
                },
                select: { type: true, requestedInTime: true, requestedOutTime: true },
            });
            const requestedIn = parseDate(requested_in_time);
            const requestedOut = parseDate(requested_out_time);
            const duplicate = pendingRows.some((row) => {
                if (row.type !== type) return false;
                if (!requestedIn && !requestedOut) {
                    return !row.requestedInTime && !row.requestedOutTime;
                }
                return Boolean(
                    requestedIn && row.requestedInTime &&
                    requestedOut && row.requestedOutTime &&
                    requestedIn.getTime() === new Date(row.requestedInTime).getTime() &&
                    requestedOut.getTime() === new Date(row.requestedOutTime).getTime()
                );
            });
            if (duplicate) {
                return cb({ code: grpc.status.ALREADY_EXISTS, message: 'An identical pending regularisation already exists for this time entry' });
            }

            const assignment = await getAssignedPenalizationPolicy(organization_id, employee_id, regDate);
            const potentialPenalty = computePotentialPenalty(attendance, assignment?.policy);
            const originalAttendance = await buildOriginalAttendanceSnapshot(attendance);

            // Create the regularisation record
            const reg = await prisma.attendanceRegularisation.create({
                data: { deletedAt: null,
                    organizationId: organization_id,
                    attendanceId: attendance.id,
                    employeeId: employee_id,
                    date: regDate,
                    type,
                    requestedInTime: parseDate(requested_in_time),
                    requestedOutTime: parseDate(requested_out_time),
                    note: note.trim(),
                    status: 'PENDING',
                    isBulkAction: false,
                    createdBy: employee_id,
                    originalAttendance,
                    potentialPenalty,
                    history: [{ at: new Date().toISOString(), action: 'CREATED', by: employee_id, status: 'PENDING', type }],
                },
            });

            // Start approval flow via gRPC
            const approvalProto = loadProto('approval');
            const approvalAddr = process.env.APPROVAL_SERVICE_ADDR || 'localhost:50055';
            const approvalClient = new approvalProto.ApprovalInstanceService(
                approvalAddr,
                grpc.credentials.createInsecure(),
            );

            const startReq = {
                organization_id,
                entity_id: reg.id,
                entity_type: 'REGULARISATION',
                employee_id,
            };

            approvalClient.StartApproval(startReq, (err, resp) => {
                if (err) {
                    console.error('[regularisation-service] StartApproval failed:', err.message);
                    // Non-fatal: regularisation is created, approval can be retried
                } else if (resp?.approval?.id) {
                    prisma.attendanceRegularisation.update({
                        where: { id: reg.id },
                        data: { approvalInstanceId: resp.approval.id },
                    }).catch(e => console.error('[regularisation-service] Failed to link approval instance:', e.message));
                } else {
                    console.error('[regularisation-service] StartApproval returned no approval id:', JSON.stringify(resp));
                }
            });

            cb(null, { regularisation: mapReg(reg) });
        } catch (e) {
            console.error('[regularisation-service] CreateRegularisation error:', e);
            cb({ code: grpc.status.INTERNAL, message: e.message });
        }
    },

    /* --------------------------------------------------------
       GetRegularisationUsage
    -------------------------------------------------------- */
    GetRegularisationUsage: async (call, cb) => {
        try {
            const { organization_id, employee_id, month } = call.request;
            if (!organization_id || !employee_id) return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'organization_id and employee_id required' });
            const base = month && /^\d{4}-\d{2}$/.test(month) ? new Date(`${month}-01T00:00:00`) : new Date();
            const { periodStart, periodEnd } = getMonthRange(base);

            // Prefer TTP regularisation config (UI source of truth); fallback to attendance policy.
            let maxRequests = 3;
            let hasLimit = true;
            try {
                const ttp = await prisma.timeTrackingPolicies.findFirst({ where: { organizationId: organization_id, deletedAt: null, isDefault: true } });
                const cfg = ttp?.regularisationConfig && typeof ttp.regularisationConfig === 'object' ? ttp.regularisationConfig : {};
                const freq = String(cfg.attendanceRegularisationFrequency || 'Month').toUpperCase();
                hasLimit = cfg.attendanceRegularisationFrequencyEnabled === true;
                if (hasLimit) maxRequests = Math.max(0, Number(cfg.attendanceRegularisationTimes) || 0);
                // This endpoint is month-based; if TTP is month, use its limit. Otherwise fallback below.
                if (!(freq === 'MONTH' || freq === 'MONTHLY')) {
                    const policy = await getAttendancePolicy(organization_id);
                    maxRequests = policy?.maxRegularisationRequests != null ? policy.maxRegularisationRequests : maxRequests;
                }
            } catch {
                const policy = await getAttendancePolicy(organization_id);
                maxRequests = policy?.maxRegularisationRequests != null ? policy.maxRegularisationRequests : 3;
            }

            // Count by attendance/regularisation date (not createdAt).
            const usedCount = await prisma.attendanceRegularisation.count({
                where: { deletedAt: null, organizationId: organization_id, employeeId: employee_id, status: { in: ['PENDING', 'APPROVED'] }, date: { gte: periodStart, lte: periodEnd } },
            });
            const remaining = hasLimit ? Math.max(0, maxRequests - usedCount) : 999;
            cb(null, { used: usedCount, max: hasLimit ? maxRequests : 0, remaining, period: `${periodStart.getFullYear()}-${String(periodStart.getMonth()+1).padStart(2,'0')}` });
        } catch (e) { cb({ code: grpc.status.INTERNAL, message: e.message }); }
    },

    /* --------------------------------------------------------
       GetRegularisation
    -------------------------------------------------------- */
    GetRegularisation: async (call, cb) => {
        try {
            const { regularisation_id } = call.request;
            if (!regularisation_id) {
                return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'regularisation_id required' });
            }

            const reg = await prisma.attendanceRegularisation.findFirst({
                where: { deletedAt: null, id: regularisation_id },
            });
            if (!reg) {
                return cb({ code: grpc.status.NOT_FOUND, message: 'Regularisation not found' });
            }

            cb(null, { regularisation: mapReg(reg) });
        } catch (e) {
            cb({ code: grpc.status.INTERNAL, message: e.message });
        }
    },

    /* --------------------------------------------------------
       UpdateRegularisation (edit pending request)
    -------------------------------------------------------- */
    UpdateRegularisation: async (call, cb) => {
        try {
            const { regularisation_id, organization_id, employee_id, type, requested_in_time, requested_out_time, note } = call.request;
            if (!regularisation_id || !organization_id || !employee_id) return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'regularisation_id, organization_id, employee_id required' });
            const reg = await prisma.attendanceRegularisation.findFirst({ where: { id: regularisation_id, organizationId: organization_id, employeeId: employee_id, deletedAt: null } });
            if (!reg) return cb({ code: grpc.status.NOT_FOUND, message: 'Regularisation not found' });
            if (reg.status !== 'PENDING') return cb({ code: grpc.status.FAILED_PRECONDITION, message: 'Only pending regularisation requests can be edited' });
            if (!type || !['ADJUST_LOGS', 'EXEMPT_PENALTY'].includes(type)) return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'Invalid type' });
            if (!note || !note.trim()) return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'note is required' });
            if (type === 'ADJUST_LOGS' && (!requested_in_time || !requested_out_time)) return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'requested_in_time and requested_out_time required for ADJUST_LOGS' });

            const attendance = await prisma.attendance.findFirst({ where: { id: reg.attendanceId, deletedAt: null } });
            const oldValues = { type: reg.type, requested_in_time: reg.requestedInTime?.toISOString()||'', requested_out_time: reg.requestedOutTime?.toISOString()||'', note: reg.note };
            const newValues = { type, requested_in_time: requested_in_time||'', requested_out_time: requested_out_time||'', note: note.trim() };
            const updated = await prisma.attendanceRegularisation.update({
                where: { id: reg.id },
                data: {
                    type,
                    requestedInTime: parseDate(requested_in_time),
                    requestedOutTime: parseDate(requested_out_time),
                    note: note.trim(),
                    updatedBy: employee_id,
                    potentialPenalty: computePotentialPenalty(attendance || {}, (await getAssignedPenalizationPolicy(organization_id, employee_id, reg.date))?.policy),
                    history: pushHistory(reg, { action: 'EDITED', by: employee_id, old: oldValues, new: newValues }),
                }
            });
            cb(null, { regularisation: mapReg(updated) });
        } catch (e) { cb({ code: grpc.status.INTERNAL, message: e.message }); }
    },

    /* --------------------------------------------------------
       CancelRegularisation
    -------------------------------------------------------- */
    CancelRegularisation: async (call, cb) => {
        try {
            const { regularisation_id, organization_id, employee_id, reason } = call.request;
            if (!regularisation_id || !organization_id || !employee_id) return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'regularisation_id, organization_id, employee_id required' });
            const reg = await prisma.attendanceRegularisation.findFirst({ where: { id: regularisation_id, organizationId: organization_id, employeeId: employee_id, deletedAt: null } });
            if (!reg) return cb({ code: grpc.status.NOT_FOUND, message: 'Regularisation not found' });
            if (reg.status !== 'PENDING') return cb({ code: grpc.status.FAILED_PRECONDITION, message: 'Only pending regularisation requests can be cancelled' });
            const updated = await prisma.attendanceRegularisation.update({
                where: { id: reg.id },
                data: {
                    status: 'CANCELLED',
                    cancelledAt: new Date(),
                    cancelledBy: employee_id,
                    rejectReason: reason || 'Cancelled by employee',
                    history: pushHistory(reg, { action: 'CANCELLED', by: employee_id, reason: reason || 'Cancelled by employee' }),
                }
            });
            cb(null, { regularisation: mapReg(updated) });
        } catch (e) { cb({ code: grpc.status.INTERNAL, message: e.message }); }
    },

    /* --------------------------------------------------------
       ListRegularisations
    -------------------------------------------------------- */
    ListRegularisations: async (call, cb) => {
        try {
            const { employee_id, organization_id, status, date_from, date_to } = call.request;

            const where = {};
            if (employee_id) where.employeeId = employee_id;
            if (organization_id) where.organizationId = organization_id;
            if (status) where.status = status;
            if (date_from || date_to) {
                where.date = {};
                if (date_from) where.date.gte = parseDate(date_from);
                if (date_to) where.date.lte = parseDate(date_to);
            }

            const list = await prisma.attendanceRegularisation.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                include: { employee: { select: { fullName: true, firstName: true, lastName: true, employeeCode: true } } },
            });

            cb(null, { regularisations: list.map(mapReg) });
        } catch (e) {
            cb({ code: grpc.status.INTERNAL, message: e.message });
        }
    },

    /* --------------------------------------------------------
       BulkRegularise — admin direct action, bypasses approval
    -------------------------------------------------------- */
    BulkRegularise: async (call, cb) => {
        try {
            const { organization_id, admin_id, items, confirmation_flag } = call.request;

            if (confirmation_flag !== 'CONFIRMED') {
                return cb({ code: grpc.status.FAILED_PRECONDITION, message: 'confirmation_flag must be CONFIRMED' });
            }
            if (!admin_id || !organization_id) {
                return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'admin_id and organization_id required' });
            }
            if (!items || items.length === 0) {
                return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'items array is required' });
            }

            const results = [];

            for (const item of items) {
                try {
                    const regDate = parseDate(item.date) || new Date();
                    const type = item.type || 'EXEMPT_PENALTY';

                    // Find attendance record
                    const dayStart = new Date(regDate);
                    dayStart.setHours(0, 0, 0, 0);
                    const dayEnd = new Date(regDate);
                    dayEnd.setHours(23, 59, 59, 999);

                    const attendance = await prisma.attendance.findFirst({
                        where: { deletedAt: null,
                            employeeId: item.employee_id,
                            date: { gte: dayStart, lte: dayEnd },
                        },
                    });
                    if (!attendance) {
                        results.push({ attendance_id: item.attendance_id || '', status: 'FAILED', message: 'Attendance not found' });
                        continue;
                    }

                    // Create regularisation (bulk, no approval)
                    const reg = await prisma.attendanceRegularisation.create({
                        data: { deletedAt: null,
                            organizationId: organization_id,
                            attendanceId: attendance.id,
                            employeeId: item.employee_id,
                            date: regDate,
                            type,
                            requestedInTime: parseDate(item.requested_in_time),
                            requestedOutTime: parseDate(item.requested_out_time),
                            note: item.note || 'Bulk admin action',
                            status: 'APPROVED',
                            isBulkAction: true,
                            createdBy: admin_id,
                        },
                    });

                    // Apply the regularisation directly to the attendance record
                    await applyRegularisationToAttendance(reg, attendance);

                    results.push({ attendance_id: attendance.id, status: 'SUCCESS', message: 'Regularised' });
                } catch (e) {
                    results.push({ attendance_id: item.attendance_id || '', status: 'FAILED', message: e.message });
                }
            }

            // Write AdminAuditLog
            const affectedEmployeeIds = items.map(i => i.employee_id);
            const affectedDates = items.map(i => i.date);
            await prisma.adminAuditLog.create({
                data: { deletedAt: null,
                    adminId: admin_id,
                    organizationId: organization_id,
                    action: 'BULK_REGULARISE',
                    entityType: 'REGULARISATION',
                    changes: {
                        employee_ids: affectedEmployeeIds,
                        dates: affectedDates,
                        count: results.filter(r => r.status === 'SUCCESS').length,
                    },
                },
            });

            cb(null, { processed: results.filter(r => r.status === 'SUCCESS').length, results });
        } catch (e) {
            console.error('[regularisation-service] BulkRegularise error:', e);
            cb({ code: grpc.status.INTERNAL, message: e.message });
        }
    },
};

/* ============================================================
   HELPER: Apply regularisation to the actual Attendance record
   Called on approval (via Redis) or bulk action (direct).
============================================================ */
async function applyRegularisationToAttendance(reg, attendance) {
    const clearPenalty = { isPenalized: false, penaltyDays: null, penaltyReason: null, penaltyType: null };
    if (reg.type === 'ADJUST_LOGS') {
        const updateData = { status: 'REGULARISED', ...clearPenalty };
        if (reg.requestedInTime) updateData.checkIn = reg.requestedInTime;
        if (reg.requestedOutTime) updateData.checkOut = reg.requestedOutTime;
        await prisma.attendance.update({ where: { id: attendance.id }, data: updateData });
    } else if (reg.type === 'EXEMPT_PENALTY') {
        // Exempt from penalty: clear penalty and mark regularised (no physical presence claimed)
        await prisma.attendance.update({
            where: { id: attendance.id },
            data: { status: 'REGULARISED', ...clearPenalty },
        });
    }
}

/* ============================================================
   HELPER: Apply an approved On-Duty (WORKDAY) request to Attendance
   Mirrors the gateway's direct-approval write-back so both the approval
   inbox path and the HR/Admin override path converge on the same state.
============================================================ */
function odDayKey(date) {
    const d = new Date(date);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function odLocalDayBounds(date) {
    const d = new Date(date);
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    return { start, end };
}

function odHours(duration, startTime, endTime) {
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

function odWindow(dayKeyValue, duration, startTime, endTime, halfDaySession) {
    if (duration === 'HOURLY' && startTime && endTime) return { checkIn: startTime, checkOut: endTime };
    if (duration === 'HALF_DAY') {
        if (halfDaySession === 'SECOND_HALF') {
            return { checkIn: new Date(`${dayKeyValue}T14:00:00`), checkOut: new Date(`${dayKeyValue}T18:00:00`) };
        }
        return { checkIn: new Date(`${dayKeyValue}T09:30:00`), checkOut: new Date(`${dayKeyValue}T13:30:00`) };
    }
    return { checkIn: new Date(`${dayKeyValue}T09:30:00`), checkOut: new Date(`${dayKeyValue}T17:30:00`) };
}

async function applyOnDutyToAttendance(req, approverId, remarks) {
    const start = new Date(req.startDate);
    const end = req.endDate ? new Date(req.endDate) : start;
    const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    const last = new Date(end.getFullYear(), end.getMonth(), end.getDate());
    const duration = String(req.duration || 'FULL_DAY').toUpperCase();
    const halfDaySession = String(req.halfDaySession || '').toUpperCase();
    const hours = odHours(duration, req.startTime, req.endTime);
    const attendanceIds = [];

    let guard = 0;
    while (cursor <= last && guard < 62) {
        guard += 1;
        const dayKeyValue = odDayKey(cursor);
        const { start: dayStart, end: dayEnd } = odLocalDayBounds(cursor);
        const existing = await prisma.attendance.findFirst({
            where: {
                deletedAt: null,
                organizationId: req.organizationId,
                employeeId: req.employeeId,
                date: { gte: dayStart, lt: dayEnd },
            },
        });
        const window = odWindow(dayKeyValue, duration, req.startTime, req.endTime, halfDaySession);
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

        const attendance = existing
            ? await prisma.attendance.update({ where: { id: existing.id }, data })
            : await prisma.attendance.create({
                data: {
                    organizationId: req.organizationId,
                    employeeId: req.employeeId,
                    date: dayStart,
                    ...data,
                },
            });
        attendanceIds.push(attendance.id);
        cursor.setDate(cursor.getDate() + 1);
    }

    return attendanceIds;
}

async function approvalActor(approvalInstanceId, action) {
    if (!approvalInstanceId) return { id: null, remarks: null };
    const log = await prisma.approvalLogs.findFirst({
        where: { approvalId: approvalInstanceId, action },
        orderBy: { approvedAt: 'desc' },
    });
    return { id: log?.approverId || null, remarks: log?.remarks || null };
}

/* ============================================================
   REDIS PUBSUB — subscribe to approval.instance.completed
   When a REGULARISATION approval is finalized, write back to Attendance.
============================================================ */
async function subscribeToApprovalEvents() {
    await subscribe('approval.instance.completed', async (event) => {
        try {
            if (event.entityType === 'WORKDAY') {
                const wd = await prisma.workdayRequests.findFirst({
                    where: { deletedAt: null, id: event.entityId },
                });
                if (!wd) {
                    console.warn(`[regularisation-service] Workday ${event.entityId} not found for approval event`);
                    return;
                }
                if (wd.type !== 'ON_DUTY' && wd.type !== 'PARTIAL_DAY') return;

                if (event.finalStatus === 'COMPLETED') {
                    if (wd.status !== 'PENDING') return; // idempotent
                    const actor = await approvalActor(event.approvalInstanceId, 'APPROVED');
                    let attendanceIds = [];
                    if (wd.type === 'ON_DUTY') attendanceIds = await applyOnDutyToAttendance(wd, actor.id, actor.remarks);
                    await prisma.workdayRequests.update({
                        where: { id: wd.id },
                        data: {
                            status: 'APPROVED',
                            approvedAt: new Date(),
                            approvedBy: actor.id || null,
                            remarks: actor.remarks || wd.remarks || null,
                            attendanceId: attendanceIds[0] || wd.attendanceId || null,
                        },
                    });
                    console.log(`[regularisation-service] ${wd.type} ${wd.id} APPROVED via approval event`);
                } else if (event.finalStatus === 'REJECTED') {
                    if (wd.status !== 'PENDING') return;
                    const actor = await approvalActor(event.approvalInstanceId, 'REJECTED');
                    await prisma.workdayRequests.update({
                        where: { id: wd.id },
                        data: {
                            status: 'REJECTED',
                            approvedAt: new Date(),
                            approvedBy: actor.id || null,
                            remarks: actor.remarks || 'Rejected',
                        },
                    });
                    console.log(`[regularisation-service] ${wd.type} ${wd.id} REJECTED via approval event`);
                }
                return;
            }

            if (event.entityType !== 'REGULARISATION') return;

            const reg = await prisma.attendanceRegularisation.findFirst({
                where: { deletedAt: null, id: event.entityId },
            });
            if (!reg) {
                console.warn(`[regularisation-service] Regularisation ${event.entityId} not found for approval event`);
                return;
            }

            if (event.finalStatus === 'COMPLETED') {
                if (reg.status !== 'PENDING') return; // idempotent
                const attendance = await prisma.attendance.findFirst({ where: { deletedAt: null, id: reg.attendanceId } });
                if (attendance) await applyRegularisationToAttendance(reg, attendance);
                await prisma.attendanceRegularisation.update({
                    where: { id: reg.id },
                    data: { status: 'APPROVED', history: pushHistory(reg, { action: 'APPROVED', by: event?.actorId || 'approval', approvalInstanceId: event.approvalInstanceId }) },
                });
                console.log(`[regularisation-service] Regularisation ${reg.id} APPROVED via approval event`);
            } else if (event.finalStatus === 'REJECTED') {
                if (reg.status !== 'PENDING') return;
                await prisma.attendanceRegularisation.update({
                    where: { id: reg.id },
                    data: { status: 'REJECTED', rejectReason: event?.remarks || reg.rejectReason || 'Rejected', history: pushHistory(reg, { action: 'REJECTED', by: event?.actorId || 'approval', reason: event?.remarks || '' }) },
                });
                console.log(`[regularisation-service] Regularisation ${reg.id} REJECTED via approval event`);
            }
        } catch (err) {
            console.error('[regularisation-service] Error processing approval event:', err.message);
        }
    });

    console.log('[regularisation-service] Subscribed to approval.instance.completed');
}

/* ============================================================
   MAIN SERVER BOOTSTRAP
============================================================ */
async function main() {
    await checkDbConnection('attendance-regularisation-service');

    // Subscribe to Redis approval events
    await subscribeToApprovalEvents();

    const server = new grpc.Server();
    server.addService(proto.RegularisationService.service, impl);

    await new Promise((resolve, reject) => {
        server.bindAsync(
            `0.0.0.0:${PORT}`,
            grpc.ServerCredentials.createInsecure(),
            (err) => (err ? reject(err) : resolve())
        );
    });

    console.log(`[attendance-regularisation-service] gRPC running on :${PORT}`);

    const shutdown = async (signal) => {
        console.log(`\n[attendance-regularisation-service] Received ${signal}, shutting down gracefully...`);
        try {
            server.tryShutdown((err) => {
                if (err) {
                    console.error('[attendance-regularisation-service] Force closing:', err);
                    server.forceShutdown();
                } else {
                    console.log('[attendance-regularisation-service] gRPC server stopped.');
                }
            });
            await prisma.$disconnect();
            process.exit(0);
        } catch (e) {
            console.error('[attendance-regularisation-service] Shutdown error:', e);
            process.exit(1);
        }
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
    console.error('[attendance-regularisation-service] Fatal error:', err);
    process.exit(1);
});
