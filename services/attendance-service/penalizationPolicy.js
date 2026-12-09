import { grpc } from "@jury-hrms/proto";
import { prisma } from "@jury-hrms/db/client.js";

function rpcError(code, message) { const e = new Error(message); e.rpcCode = code; return e; }
const invalid = (msg) => rpcError(grpc.status.INVALID_ARGUMENT, msg);
const notFound = (msg) => rpcError(grpc.status.NOT_FOUND, msg);
const alreadyExists = (msg) => rpcError(grpc.status.ALREADY_EXISTS, msg);
const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;
function assertObjectId(value, field) { if (typeof value !== "string" || !OBJECT_ID_RE.test(value)) throw invalid(`${field}: must be a valid id`); return value; }
function parseDateOnly(str) {
  if (!str || typeof str !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str.trim());
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2]-1, +m[3]));
  return isNaN(d.getTime()) ? null : d;
}
function formatDateOnly(d) { return d ? d.toISOString().slice(0,10) : ""; }
function toApiPolicy(p) {
  if (!p) return undefined;
  return {
    id: p.id,
    organization_id: p.organizationId,
    name: p.name,
    description: p.description ?? "",
    status: p.status,
    is_default: p.isDefault,
    effective_from: p.effectiveFrom ? formatDateOnly(p.effectiveFrom) : "",
    deduction_mode: p.deductionMode || "LOSS_OF_PAY",
    buffer_days: p.bufferDays ?? 0,
    reasons: p.reasons ?? [],
    rules_json: JSON.stringify(p.rules ?? {}),
    is_active: p.isActive ?? true,
    created_at: p.createdAt ? p.createdAt.toISOString() : "",
    updated_at: p.updatedAt ? p.updatedAt.toISOString() : "",
  };
}
function toApiAssignment(a) {
  if (!a) return undefined;
  return {
    id: a.id, organization_id: a.organizationId, policy_id: a.policyId, employee_id: a.employeeId,
    effective_from: a.effectiveFrom ? formatDateOnly(a.effectiveFrom) : "",
    effective_to: a.effectiveTo ? formatDateOnly(a.effectiveTo) : "",
    created_at: a.createdAt ? a.createdAt.toISOString() : "",
    updated_at: a.updatedAt ? a.updatedAt.toISOString() : "",
  };
}
function parseRules(rulesJson) {
  if (!rulesJson) return {};
  try { const v = JSON.parse(rulesJson); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { throw invalid("rules_json: must be valid JSON object"); }
}
function parseAssignDates(req) {
  const effectiveFrom = parseDateOnly(req.effective_from);
  if (!effectiveFrom) throw invalid("effective_from: must be a valid YYYY-MM-DD date");
  const effectiveTo = req.effective_to ? parseDateOnly(req.effective_to) : null;
  if (req.effective_to && !effectiveTo) throw invalid("effective_to: must be a valid YYYY-MM-DD date");
  if (effectiveTo && effectiveTo.getTime() < effectiveFrom.getTime()) throw invalid("effective_to: must be on or after effective_from");
  return { effectiveFrom, effectiveTo };
}
async function requireAssignablePolicy(organizationId, policyId) {
  const policy = await prisma.penalizationPolicies.findFirst({ where: { id: policyId, organizationId }, select: { id:true, status:true, deletedAt:true } });
  if (!policy) throw notFound("Penalization policy not found in organization");
  if (policy.deletedAt || policy.status !== "ACTIVE") throw alreadyExists("POLICY_NOT_ASSIGNABLE: Only active policies can be assigned.");
  return policy;
}
async function assignEmployeeInTx(tx, { organizationId, policyId, employeeId, effectiveFrom, effectiveTo }) {
  const existing = await tx.penalizationPolicyAssignments.findMany({ where: { organizationId, employeeId, deletedAt: null } });
  const fromMs = effectiveFrom.getTime();
  const toMs = effectiveTo ? effectiveTo.getTime() : Infinity;
  const priorOpen = existing.filter(a => a.effectiveTo === null && a.effectiveFrom.getTime() < fromMs);
  const priorOpenIds = new Set(priorOpen.map(a => a.id));
  for (const a of existing) {
    if (priorOpenIds.has(a.id)) continue;
    const aStart = a.effectiveFrom.getTime(); const aEnd = a.effectiveTo ? a.effectiveTo.getTime() : Infinity;
    if (aStart <= toMs && fromMs <= aEnd) throw alreadyExists(`ASSIGNMENT_OVERLAP[${employeeId}]: This employee already has a penalization policy for the selected date range.`);
  }
  for (const row of priorOpen) {
    await tx.penalizationPolicyAssignments.update({ where: { id: row.id }, data: { effectiveTo: new Date(fromMs - 1), updatedAt: new Date() } });
  }
  return tx.penalizationPolicyAssignments.create({
    data: { organizationId, policyId, employeeId, effectiveFrom, effectiveTo, deletedAt: null }
  });
}
function wrapHandler(handler) {
  return async (call, cb) => {
    try { await handler(call, cb); }
    catch (e) {
      if (e.rpcCode) return cb({ code: e.rpcCode, message: e.message });
      console.error("[penalization-policy]", e);
      cb({ code: grpc.status.INTERNAL, message: e.message || "Internal error" });
    }
  };
}

export const penalizationPolicyImpl = {
  CreatePenalizationPolicy: wrapHandler(async (call, cb) => {
    const req = call.request; const organizationId = req.organization_id;
    if (!organizationId) throw invalid("organization_id is required");
    const name = String(req.name || "").trim();
    if (!name) throw invalid("name is required");
    const status = ["DRAFT","ACTIVE","ARCHIVED"].includes(req.status) ? req.status : "DRAFT";
    const isDefault = req.is_default === true;
    const effectiveFrom = req.effective_from ? parseDateOnly(req.effective_from) : null;
    const rules = parseRules(req.rules_json);
    const policy = await prisma.$transaction(async (tx) => {
      if (isDefault) {
        const existing = await tx.penalizationPolicies.findFirst({ where: { organizationId, isDefault: true, deletedAt: null }, select:{id:true,name:true} });
        if (existing) throw alreadyExists(`Organization already has a default penalization policy: "${existing.name}"`);
      }
      return tx.penalizationPolicies.create({ data: {
        organizationId, name, description: req.description ? String(req.description).trim() : null, status, isDefault,
        effectiveFrom, deductionMode: req.deduction_mode || "LOSS_OF_PAY", bufferDays: Number(req.buffer_days || 0),
        reasons: Array.isArray(req.reasons) ? req.reasons : [], rules, isActive: req.is_active !== false, deletedAt: null,
      }});
    });
    cb(null, { policy: toApiPolicy(policy), message: "Penalization policy created", success: true });
  }),

  UpdatePenalizationPolicy: wrapHandler(async (call, cb) => {
    const req = call.request; const organizationId = req.organization_id;
    if (!organizationId) throw invalid("organization_id is required");
    assertObjectId(req.policy_id, "policy_id");
    const existing = await prisma.penalizationPolicies.findFirst({ where: { id: req.policy_id, organizationId, deletedAt: null } });
    if (!existing) throw notFound("Penalization policy not found");
    const name = String(req.name || "").trim(); if (!name) throw invalid("name is required");
    const status = ["DRAFT","ACTIVE","ARCHIVED"].includes(req.status) ? req.status : existing.status;
    const isDefault = req.is_default === true;
    const effectiveFrom = req.effective_from ? parseDateOnly(req.effective_from) : existing.effectiveFrom;
    const rules = req.rules_json ? parseRules(req.rules_json) : (existing.rules || {});
    const policy = await prisma.$transaction(async (tx) => {
      if (isDefault && !existing.isDefault) {
        const other = await tx.penalizationPolicies.findFirst({ where: { organizationId, isDefault: true, deletedAt: null, id:{not:existing.id} }, select:{id:true,name:true} });
        if (other) throw alreadyExists(`Organization already has a default penalization policy: "${other.name}"`);
      }
      return tx.penalizationPolicies.update({ where: { id: existing.id }, data: {
        name, description: req.description ? String(req.description).trim() : null, status, isDefault,
        effectiveFrom, deductionMode: req.deduction_mode || existing.deductionMode, bufferDays: Number(req.buffer_days ?? existing.bufferDays ?? 0),
        reasons: Array.isArray(req.reasons) ? req.reasons : existing.reasons, rules, isActive: req.is_active !== false, updatedAt: new Date(),
      }});
    });
    cb(null, { policy: toApiPolicy(policy), message: "Penalization policy updated", success: true });
  }),

  GetPenalizationPolicy: wrapHandler(async (call, cb) => {
    const { policy_id, organization_id } = call.request;
    if (!organization_id) throw invalid("organization_id is required");
    assertObjectId(policy_id, "policy_id");
    const policy = await prisma.penalizationPolicies.findFirst({ where: { id: policy_id, organizationId: organization_id, deletedAt: null } });
    if (!policy) throw notFound("Penalization policy not found");
    cb(null, { policy: toApiPolicy(policy), message: "ok", success: true });
  }),

  ListPenalizationPolicies: wrapHandler(async (call, cb) => {
    const { organization_id } = call.request;
    if (!organization_id) throw invalid("organization_id is required");
    const policies = await prisma.penalizationPolicies.findMany({ where: { organizationId: organization_id, deletedAt: null }, orderBy: { createdAt: "desc" } });
    cb(null, { policies: policies.map(toApiPolicy), message: "ok", success: true });
  }),

  ArchivePenalizationPolicy: wrapHandler(async (call, cb) => {
    const { policy_id, organization_id } = call.request;
    if (!organization_id) throw invalid("organization_id is required");
    assertObjectId(policy_id, "policy_id");
    const existing = await prisma.penalizationPolicies.findFirst({ where: { id: policy_id, organizationId: organization_id, deletedAt: null } });
    if (!existing) throw notFound("Penalization policy not found");
    const policy = await prisma.penalizationPolicies.update({ where: { id: existing.id }, data: { status: "ARCHIVED", isDefault: false, deletedAt: new Date(), updatedAt: new Date() } });
    cb(null, { policy: toApiPolicy(policy), message: "Penalization policy archived", success: true });
  }),

  AssignPenalizationPolicy: wrapHandler(async (call, cb) => {
    const req = call.request; const organizationId = req.organization_id;
    if (!organizationId) throw invalid("organization_id is required");
    assertObjectId(req.employee_id, "employee_id"); assertObjectId(req.policy_id, "policy_id");
    const employee = await prisma.organizationEmployees.findFirst({ where: { id: req.employee_id, organizationId, deletedAt: null }, select:{id:true} });
    if (!employee) throw notFound(`EMPLOYEE_NOT_FOUND[${req.employee_id}]: Employee could not be found in this organization.`);
    await requireAssignablePolicy(organizationId, req.policy_id);
    const { effectiveFrom, effectiveTo } = parseAssignDates(req);
    const assignment = await prisma.$transaction((tx) => assignEmployeeInTx(tx, { organizationId, policyId: req.policy_id, employeeId: req.employee_id, effectiveFrom, effectiveTo }));
    cb(null, { assignment: toApiAssignment(assignment), message: "Policy assigned", success: true });
  }),

  BulkAssignPenalizationPolicy: wrapHandler(async (call, cb) => {
    const req = call.request; const organizationId = req.organization_id;
    if (!organizationId) throw invalid("organization_id is required");
    assertObjectId(req.policy_id, "policy_id");
    const employeeIds = [...new Set((req.employee_ids || []).map(String))];
    if (!employeeIds.length) throw invalid("employee_ids: at least one employee is required");
    employeeIds.forEach(id => assertObjectId(id, "employee_ids"));
    const { effectiveFrom, effectiveTo } = parseAssignDates(req);
    await requireAssignablePolicy(organizationId, req.policy_id);
    const members = await prisma.organizationEmployees.findMany({ where: { id: { in: employeeIds }, organizationId, deletedAt: null }, select:{id:true} });
    const found = new Set(members.map(e => e.id));
    const missing = employeeIds.filter(id => !found.has(id));
    if (missing.length) throw notFound(`EMPLOYEE_NOT_FOUND[${missing.join(',')}]: Employee could not be found in this organization.`);
    let assignedCount = 0;
    await prisma.$transaction(async (tx) => {
      for (const employeeId of employeeIds) {
        await assignEmployeeInTx(tx, { organizationId, policyId: req.policy_id, employeeId, effectiveFrom, effectiveTo });
        assignedCount += 1;
      }
    }, { timeout: 30_000, maxWait: 10_000 });
    cb(null, { assigned_count: assignedCount, message: `${assignedCount} employee(s) assigned`, success: true });
  }),

  ListPenalizationPolicyAssignments: wrapHandler(async (call, cb) => {
    const req = call.request; const organizationId = req.organization_id;
    if (!organizationId) throw invalid("organization_id is required");
    const where = { organizationId, deletedAt: null };
    if (req.policy_id) where.policyId = assertObjectId(req.policy_id, "policy_id");
    if (req.employee_id) where.employeeId = assertObjectId(req.employee_id, "employee_id");
    const assignments = await prisma.penalizationPolicyAssignments.findMany({ where, orderBy: { effectiveFrom: "desc" } });
    cb(null, { assignments: assignments.map(toApiAssignment), message: "ok", success: true });
  }),

  EvaluatePenalization: wrapHandler(async (call, cb) => {
    const { organization_id, employee_id, month } = call.request;
    if (!organization_id) throw invalid("organization_id is required");
    const monthStr = String(month || '').trim();
    const m = /^(\d{4})-(\d{2})$/.exec(monthStr);
    if (!m) throw invalid("month: must be YYYY-MM");
    const year = +m[1], mon = +m[2];
    const start = new Date(Date.UTC(year, mon - 1, 1));
    const end = new Date(Date.UTC(year, mon, 0, 23, 59, 59, 999));
    const todayUTC = new Date(); todayUTC.setUTCHours(0,0,0,0);

    const dayOfWeekName = (d) => ['SUNDAY','MONDAY','TUESDAY','WEDNESDAY','THURSDAY','FRIDAY','SATURDAY'][d.getUTCDay()];
    const nthWeekdayOfMonth = (d) => Math.floor((d.getUTCDate() - 1) / 7) + 1;
    const isLastWeekdayOfMonth = (d) => { const n=new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()+7)); return n.getUTCMonth() !== d.getUTCMonth(); };
    const matchFreq = (freq, d) => {
      const f = String(freq||'ALL').toUpperCase();
      if (f === 'ALL') return true;
      const n = nthWeekdayOfMonth(d);
      if (f === 'FIRST') return n===1; if (f === 'SECOND') return n===2; if (f === 'THIRD') return n===3; if (f === 'FOURTH') return n===4; if (f === 'FIFTH') return n===5;
      if (f === 'LAST') return isLastWeekdayOfMonth(d);
      return false;
    };
    const isWeeklyOffDay = async (empId, dateObj) => {
      const assignment = await prisma.employeeWeeklyOffAssignment.findFirst({
        where: { deletedAt: null, employeeId: empId, effectiveFrom: { lte: dateObj }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: dateObj } }] },
        include: { weeklyOffPolicy: true }, orderBy: { effectiveFrom: 'desc' }
      });
      const offDays = assignment?.weeklyOffPolicy?.offDays;
      if (!Array.isArray(offDays)) {
        const dow = dateObj.getUTCDay();
        return dow === 0 || dow === 6;
      }
      const dow = dayOfWeekName(dateObj);
      for (const entry of offDays) {
        const day = String(entry?.day_of_week || entry?.day || '').toUpperCase();
        if (day !== dow) continue;
        const dayOffs = Array.isArray(entry?.day_offs) && entry.day_offs.length ? entry.day_offs : [{ frequency: 'ALL', day_type: entry?.type || 'FULL_DAY' }];
        if (dayOffs.some(o => matchFreq(o.frequency, dateObj) && String(o.day_type||'FULL_DAY').toUpperCase() === 'FULL_DAY')) return true;
      }
      return false;
    };
    const isHolidayDay = async (dateObj) => {
      const dayStart = new Date(Date.UTC(dateObj.getUTCFullYear(), dateObj.getUTCMonth(), dateObj.getUTCDate()));
      const dayEnd = new Date(Date.UTC(dateObj.getUTCFullYear(), dateObj.getUTCMonth(), dateObj.getUTCDate(), 23,59,59,999));
      const h = await prisma.holidays.findFirst({ where: { organizationId: organization_id, deletedAt: null, date: { gte: dayStart, lte: dayEnd } }, select: { id: true } });
      return !!h;
    };
    const hasApprovedLeave = async (empId, dateObj) => {
      const dayStart = new Date(Date.UTC(dateObj.getUTCFullYear(), dateObj.getUTCMonth(), dateObj.getUTCDate()));
      const dayEnd = new Date(Date.UTC(dateObj.getUTCFullYear(), dateObj.getUTCMonth(), dateObj.getUTCDate()+1));
      const lr = await prisma.leaveRequests.findFirst({ where: { deletedAt: null, employeeId: empId, status: 'APPROVED', startDate: { lt: dayEnd }, endDate: { gte: dayStart } }, select: { id: true } });
      return !!lr;
    };

    const empWhere = { organizationId: organization_id, deletedAt: null, isActive: true };
    if (employee_id) { assertObjectId(employee_id, 'employee_id'); empWhere.id = employee_id; }
    const employees = await prisma.organizationEmployees.findMany({ where: empWhere, select: { id: true, joiningDate: true, createdAt: true } });
    let evaluated = 0, penalized = 0, created = 0;

    for (const emp of employees) {
      const asOf = end;
      const assignmentRow = await prisma.penalizationPolicyAssignments.findFirst({
        where: { organizationId: organization_id, employeeId: emp.id, deletedAt: null, effectiveFrom: { lte: asOf }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: start } }] },
        orderBy: { effectiveFrom: 'desc' }, include: { policy: true }
      });
      let policy = assignmentRow?.policy;
      if (!policy || policy.deletedAt || policy.status !== 'ACTIVE') {
        policy = await prisma.penalizationPolicies.findFirst({
          where: { organizationId: organization_id, isDefault: true, deletedAt: null, status: 'ACTIVE' }
        });
      }
      if (!policy || policy.deletedAt || policy.status !== 'ACTIVE') { evaluated++; continue; }
      const rules = policy.rules && typeof policy.rules === 'object' ? policy.rules : {};
      const deductionMode = policy.deductionMode || 'LOSS_OF_PAY';

      const attendances = await prisma.attendance.findMany({
        where: { organizationId: organization_id, employeeId: emp.id, date: { gte: start, lte: end }, deletedAt: null }
      });
      const attByDate = new Map(attendances.map(a => [new Date(a.date).toISOString().slice(0,10), a]));

      // Create missing attendance rows for past working days with no attendance
      const noAttRule = rules.NO_ATTENDANCE;
      if (noAttRule?.enabled) {
        const joinRaw = emp.joiningDate || emp.createdAt || null;
        const joinDate = joinRaw ? new Date(joinRaw) : null;
        for (let d = new Date(start); d <= end; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()+1))) {
          if (d >= todayUTC) continue; // only past days
          if (joinDate && d < new Date(Date.UTC(joinDate.getUTCFullYear(), joinDate.getUTCMonth(), joinDate.getUTCDate()))) continue;
          const key = d.toISOString().slice(0,10);
          if (attByDate.has(key)) continue;
          if (await isWeeklyOffDay(emp.id, d)) continue;
          if (await isHolidayDay(d)) continue;
          if (await hasApprovedLeave(emp.id, d)) continue;
          const dateOnly = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
          const createdAtt = await prisma.attendance.create({
            data: {
              organizationId: organization_id,
              employeeId: emp.id,
              date: dateOnly,
              status: 'ABSENT',
              isPenalized: true,
              penaltyDays: Number(noAttRule.deductDays) || 1,
              penaltyReason: 'NO_ATTENDANCE',
              penaltyType: deductionMode,
              deletedAt: null,
            }
          }).catch(() => null);
          if (createdAtt) { attByDate.set(key, createdAtt); created++; penalized++; }
        }
      }

      for (const att of attByDate.values()) {
        const safeStatuses = ['REGULARISED', 'LEAVE', 'HOLIDAY', 'WEEKLY_OFF', 'PRESENT'];
        if (safeStatuses.includes(att.status)) {
          if (att.isPenalized) {
            await prisma.attendance.update({ where: { id: att.id }, data: { isPenalized: false, penaltyDays: null, penaltyReason: null, penaltyType: null } });
          }
          continue;
        }
        let shouldPenalize = false;
        let days = 0;
        let reason = '';

        const noAtt = rules.NO_ATTENDANCE;
        if ((att.status === 'ABSENT' || att.status === 'PENDING') && noAtt?.enabled) {
          shouldPenalize = true;
          days = Number(noAtt.deductDays) || 1;
          reason = 'NO_ATTENDANCE';
        }

        const lateRule = rules.LATE_ARRIVAL;
        if (!shouldPenalize && att.status === 'LATE' && lateRule?.enabled) {
          shouldPenalize = true;
          days = Number(lateRule.deductDays) || 0.5;
          reason = 'LATE_ARRIVAL';
        }

        const whRule = rules.WORK_HOURS_SHORTAGE;
        if (!shouldPenalize && (att.status === 'HALF_DAY' || att.status === 'LATE') && whRule?.enabled) {
          shouldPenalize = true;
          days = Number(whRule.deductDays) || 0.5;
          reason = 'WORK_HOURS_SHORTAGE';
        }

        if (shouldPenalize) {
          await prisma.attendance.update({
            where: { id: att.id },
            data: { isPenalized: true, penaltyDays: days, penaltyReason: reason, penaltyType: deductionMode }
          });
          if (!att.isPenalized) penalized++;
        } else if (att.isPenalized) {
          await prisma.attendance.update({ where: { id: att.id }, data: { isPenalized: false, penaltyDays: null, penaltyReason: null, penaltyType: null } });
        }
      }
      evaluated++;
    }

    cb(null, { evaluated, penalized, created, message: `Evaluated ${evaluated} employee(s), created ${created} missing attendance row(s), penalized ${penalized} attendance row(s)`, success: true });
  }),
};
