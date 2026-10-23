// ============================================================================
// Phase 1 — Time Tracking Policy gRPC handlers (attendance-service).
//
// Foundation only: policy identity/sections CRUD, effective-dated assignment,
// and resolution. NO attendance processing (check-in/out, punches, remote,
// regularisation, approval, biometric) — later phases.
//
// Validation contract:
//   - organizationId always comes from the trusted gateway context and is
//     used as a predicate on EVERY query (hard organization isolation).
//   - section JSON strictly validated by policyConfig.js before persistence.
//   - one active default policy per organization (transactional check).
// ============================================================================

import { grpc } from "@jury-hrms/proto";
import { prisma } from "@jury-hrms/db/client.js";
import {
  PolicyConfigError,
  parseSectionJson,
  validateSources,
  POLICY_CREATE_STATUSES,
  POLICY_UPDATE_STATUSES,
} from "./policyConfig.js";
import {
  resolveTimeTrackingPolicy,
  parseDateOnly,
  formatDateOnly,
  todayDateOnly,
  RESOLVE_REASON,
} from "./policyResolution.js";

/* ------------------------------ helpers ---------------------------------- */

function rpcError(code, message) {
  const e = new Error(message);
  e.rpcCode = code;
  return e;
}

const invalid = (msg) => rpcError(grpc.status.INVALID_ARGUMENT, msg);
const notFound = (msg) => rpcError(grpc.status.NOT_FOUND, msg);
const alreadyExists = (msg) => rpcError(grpc.status.ALREADY_EXISTS, msg);

/* ------------------- Phase 3 — stable business error codes --------------- */
// Wire format: `CODE[employeeId,employeeId]: Human sentence`.
// The gateway parses the leading CODE + bracketed ids and returns
// { error, code, employee_ids } with a stable HTTP status; the human
// sentence stays exactly as specified for direct display in toasts.

function bizError(status, code, sentence, employeeIds = []) {
  const suffix = employeeIds.length ? `[${employeeIds.join(",")}]` : "";
  return rpcError(status, `${code}${suffix}: ${sentence}`);
}

/** Locked rule 1: DRAFT/ARCHIVED policies are never assignable (HTTP 409). */
const policyNotAssignable = () =>
  bizError(
    grpc.status.ALREADY_EXISTS,
    "POLICY_NOT_ASSIGNABLE",
    "Only active policies can be assigned."
  );

/** Locked rule 8: per-employee windows must never overlap (HTTP 409). */
const assignmentOverlap = (employeeId, existing) =>
  bizError(
    grpc.status.ALREADY_EXISTS,
    "ASSIGNMENT_OVERLAP",
    existing
      ? `This employee already has a time tracking policy for the selected date range. Existing window: ${formatDateOnly(
          existing.effectiveFrom
        )} - ${
          existing.effectiveTo ? formatDateOnly(existing.effectiveTo) : "open"
        }.`
      : "This employee already has a time tracking policy for the selected date range.",
    [employeeId]
  );

/** Locked rule 10: employees must belong to the trusted organization (404). */
const employeesNotFound = (employeeIds) =>
  bizError(
    grpc.status.NOT_FOUND,
    "EMPLOYEE_NOT_FOUND",
    "Employee could not be found in this organization.",
    employeeIds
  );

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

/**
 * Reject malformed ids BEFORE they reach Prisma (Prisma throws a validation
 * error on non-ObjectId strings). Malformed id -> INVALID_ARGUMENT (400);
 * well-formed but unknown id -> NOT_FOUND (404).
 */
function assertObjectId(value, field) {
  if (typeof value !== "string" || !OBJECT_ID_RE.test(value)) {
    throw invalid(`${field}: must be a valid id`);
  }
  return value;
}

function validateName(name) {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (trimmed.length < 1 || trimmed.length > 200) {
    throw invalid("name: must be 1-200 characters");
  }
  return trimmed;
}

function validateStatus(status, allowed) {
  if (!allowed.includes(status)) {
    throw invalid(`status: must be one of ${allowed.join(", ")}`);
  }
  return status;
}

function toApiPolicy(p) {
  if (!p) return undefined;
  return {
    id: p.id,
    organization_id: p.organizationId,
    name: p.name,
    description: p.description ?? "",
    status: p.status,
    is_default: p.isDefault,
    sources: p.sources ?? [],
    capture_json: JSON.stringify(p.captureConfig ?? {}),
    regularisation_json: JSON.stringify(p.regularisationConfig ?? {}),
    remote_json: JSON.stringify(p.remoteConfig ?? {}),
    web_json: JSON.stringify(p.webConfig ?? {}),
    approval_json: JSON.stringify(p.approvalConfig ?? {}),
    created_at: p.createdAt ? p.createdAt.toISOString() : "",
    updated_at: p.updatedAt ? p.updatedAt.toISOString() : "",
  };
}

function toApiAssignment(a) {
  if (!a) return undefined;
  return {
    id: a.id,
    organization_id: a.organizationId,
    policy_id: a.policyId,
    employee_id: a.employeeId,
    effective_from: a.effectiveFrom ? formatDateOnly(a.effectiveFrom) : "",
    effective_to: a.effectiveTo ? formatDateOnly(a.effectiveTo) : "",
    created_at: a.createdAt ? a.createdAt.toISOString() : "",
    updated_at: a.updatedAt ? a.updatedAt.toISOString() : "",
  };
}

function sectionJsonFields(request) {
  return {
    capture: request.capture_json ?? "",
    regularisation: request.regularisation_json ?? "",
    remote: request.remote_json ?? "",
    web: request.web_json ?? "",
    approval: request.approval_json ?? "",
  };
}

/** Section name -> Prisma Json column (section-by-section persistence). */
const SECTION_COLUMNS = {
  capture: "captureConfig",
  regularisation: "regularisationConfig",
  remote: "remoteConfig",
  web: "webConfig",
  approval: "approvalConfig",
};

/**
 * Phase 2 (Step 14) — selectedIpNetworkIds must reference LIVE IP networks
 * that belong to THIS organization. Unknown, foreign-organization,
 * soft-deleted and DISABLED ids are rejected before persistence (Phase 1
 * extended the live set with isEnabled — runtime enforcement in
 * webPunchPolicy.js is fail-closed regardless; this check keeps the wizard
 * from saving a selection the gate would then always deny, e.g. selecting
 * another org's network or a disabled network).
 *
 * NOTE: soft-deletion is checked in JS, not with a `deletedAt: null` filter —
 * Prisma/Mongo `deletedAt: null` does not match rows where the field is absent.
 */
async function validateIpNetworks(organizationId, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  const rows = await prisma.organizationIpNetwork.findMany({
    where: { id: { in: ids }, organizationId },
    select: { id: true, deletedAt: true, isEnabled: true },
  });
  const live = new Set(
    rows.filter((r) => !r.deletedAt && r.isEnabled).map((r) => r.id)
  );
  const bad = ids.filter((id) => !live.has(id));
  if (bad.length) {
    throw invalid(
      `web.selectedIpNetworkIds: unknown, foreign, deleted, or disabled IP network(s): ${bad.join(", ")}`
    );
  }
}

/* ------------------- Phase 3 — assignment core (shared) ------------------ */

/** Parse/validate the effective-date pair of an assign request (date-only). */
function parseAssignDates(req) {
  const effectiveFrom = parseDateOnly(req.effective_from);
  if (!effectiveFrom) {
    throw invalid("effective_from: must be a valid YYYY-MM-DD date");
  }
  const effectiveTo = req.effective_to ? parseDateOnly(req.effective_to) : null;
  if (req.effective_to && !effectiveTo) {
    throw invalid("effective_to: must be a valid YYYY-MM-DD date");
  }
  if (effectiveTo && effectiveTo.getTime() < effectiveFrom.getTime()) {
    throw invalid("effective_to: must be on or after effective_from");
  }
  return { effectiveFrom, effectiveTo };
}

/**
 * Locked rule 1 — ONLY ACTIVE policies can be assigned.
 * The lookup deliberately ignores `deletedAt` so an ARCHIVED (soft-deleted)
 * policy yields the business-state 409 instead of a bare 404; assignment
 * NEVER activates or auto-promotes a policy.
 */
async function requireAssignablePolicy(organizationId, policyId) {
  const policy = await prisma.timeTrackingPolicies.findFirst({
    where: { id: policyId, organizationId },
    select: { id: true, status: true, deletedAt: true },
  });
  if (!policy) throw notFound("Time tracking policy not found in organization");
  if (policy.deletedAt || policy.status !== "ACTIVE") throw policyNotAssignable();
  return policy;
}

/**
 * The ONE implementation of the assignment window rules — always executed
 * INSIDE a transaction (single + bulk), so the final overlap validation is
 * never a pre-check outside the transaction (locked rule 9):
 *  - rows for the employee are re-read within the same transaction;
 *  - prior OPEN-ended rows starting strictly before the new row are
 *    auto-closed the previous day (history preserved; a same-day policy
 *    change closes the old row at its previous-day boundary);
 *  - any remaining intersecting row (incl. duplicates) rejects with
 *    ASSIGNMENT_OVERLAP — genuine overlaps are never allowed.
 */
async function assignEmployeeInTx(
  tx,
  { organizationId, policyId, employeeId, effectiveFrom, effectiveTo }
) {
  const existing = await tx.timeTrackingPolicyAssignments.findMany({
    where: { organizationId, employeeId, deletedAt: null },
  });

  const fromMs = effectiveFrom.getTime();
  const toMs = effectiveTo ? effectiveTo.getTime() : Infinity;
  const priorOpen = existing.filter(
    (a) => a.effectiveTo === null && a.effectiveFrom.getTime() < fromMs
  );
  const priorOpenIds = new Set(priorOpen.map((a) => a.id));

  for (const a of existing) {
    if (priorOpenIds.has(a.id)) continue;
    const aStart = a.effectiveFrom.getTime();
    const aEnd = a.effectiveTo ? a.effectiveTo.getTime() : Infinity;
    if (aStart <= toMs && fromMs <= aEnd) {
      throw assignmentOverlap(employeeId, a);
    }
  }

  for (const row of priorOpen) {
    // Close the previous open assignment the instant before the new one
    // starts (prev day 23:59:59.999) — full history stays queryable.
    await tx.timeTrackingPolicyAssignments.update({
      where: { id: row.id },
      data: { effectiveTo: new Date(fromMs - 1), updatedAt: new Date() },
    });
  }

  return tx.timeTrackingPolicyAssignments.create({
    data: {
      organizationId,
      policyId,
      employeeId,
      effectiveFrom,
      effectiveTo,
      // See create-policy note: Prisma/Mongo `deletedAt: null` filters
      // only match rows where the field exists.
      deletedAt: null,
    },
  });
}

function wrapHandler(handler) {
  return async (call, callback) => {
    try {
      await handler(call, callback);
    } catch (e) {
      if (e instanceof PolicyConfigError || e.rpcCode) {
        callback({
          code: e.rpcCode || grpc.status.INVALID_ARGUMENT,
          message: e.message,
        });
        return;
      }
      console.error("[time-tracking-policy] handler error:", e);
      callback({ code: grpc.status.INTERNAL, message: e.message || "Internal error" });
    }
  };
}

/* ------------------------------ handlers --------------------------------- */

export const timeTrackingPolicyImpl = {
  /* ------------------------------------------------ CREATE --------------- */
  CreateTimeTrackingPolicy: wrapHandler(async (call, cb) => {
    const req = call.request;
    const organizationId = req.organization_id;
    if (!organizationId) throw invalid("organization_id is required");

    const name = validateName(req.name);
    const sources = validateSources(req.sources ?? []);
    const status =
      req.status && req.status !== ""
        ? validateStatus(req.status, POLICY_CREATE_STATUSES)
        : "DRAFT";

    const raw = sectionJsonFields(req);
    const sections = {
      capture: parseSectionJson("capture", raw.capture),
      regularisation: parseSectionJson("regularisation", raw.regularisation),
      remote: parseSectionJson("remote", raw.remote),
      web: parseSectionJson("web", raw.web),
      approval: parseSectionJson("approval", raw.approval),
    };

    // Phase 2: submitted IP network ids must be live members of this org.
    await validateIpNetworks(organizationId, sections.web.selectedIpNetworkIds);

    const isDefault = req.is_default === true;

    const policy = await prisma.$transaction(async (tx) => {
      if (isDefault) {
        const existing = await tx.timeTrackingPolicies.findFirst({
          where: {
            organizationId,
            isDefault: true,
            deletedAt: null,
          },
          select: { id: true, name: true },
        });
        if (existing) {
          throw alreadyExists(
            `Organization already has a default time tracking policy: "${existing.name}"`
          );
        }
      }
      return tx.timeTrackingPolicies.create({
        data: {
          organizationId,
          name,
          description: req.description ? String(req.description).trim() : null,
          status,
          isDefault,
          sources,
          // Explicit null: Prisma/Mongo `deletedAt: null` filters require the
          // field to EXIST (they do not match missing fields) — same convention
          // used by employee-service / holiday-service creates.
          deletedAt: null,
          captureConfig: sections.capture,
          regularisationConfig: sections.regularisation,
          remoteConfig: sections.remote,
          webConfig: sections.web,
          approvalConfig: sections.approval,
        },
      });
    });

    cb(null, {
      policy: toApiPolicy(policy),
      message: "Time tracking policy created",
      success: true,
    });
  }),

  /* ------------------------------------------------ UPDATE --------------- */
  UpdateTimeTrackingPolicy: wrapHandler(async (call, cb) => {
    const req = call.request;
    const organizationId = req.organization_id;
    if (!organizationId) throw invalid("organization_id is required");
    assertObjectId(req.policy_id, "policy_id");

    const existing = await prisma.timeTrackingPolicies.findFirst({
      where: { id: req.policy_id, organizationId, deletedAt: null },
    });
    if (!existing) throw notFound("Time tracking policy not found");

    const name = validateName(req.name);

    const sources =
      req.sources && req.sources.length > 0
        ? validateSources(req.sources)
        : existing.sources;

    const status =
      req.status && req.status !== ""
        ? validateStatus(req.status, POLICY_UPDATE_STATUSES)
        : existing.status;

    // "" on a section -> keep current value; provided -> strict re-validation.
    const raw = sectionJsonFields(req);
    const keepOrParse = (sectionName, jsonStr, current) =>
      jsonStr === ""
        ? current
        : parseSectionJson(sectionName, jsonStr);

    const sections = {
      capture: keepOrParse("capture", raw.capture, existing.captureConfig),
      regularisation: keepOrParse(
        "regularisation",
        raw.regularisation,
        existing.regularisationConfig
      ),
      remote: keepOrParse("remote", raw.remote, existing.remoteConfig),
      web: keepOrParse("web", raw.web, existing.webConfig),
      approval: keepOrParse("approval", raw.approval, existing.approvalConfig),
    };

    // Phase 2: validate IP network ids only when the web section was actually
    // submitted (an omitted section keeps its current value untouched).
    if (raw.web !== "") {
      await validateIpNetworks(organizationId, sections.web.selectedIpNetworkIds);
    }

    const isDefault = req.is_default === true;

    const policy = await prisma.$transaction(async (tx) => {
      if (isDefault && !existing.isDefault) {
        const other = await tx.timeTrackingPolicies.findFirst({
          where: {
            organizationId,
            isDefault: true,
            deletedAt: null,
            id: { not: existing.id },
          },
          select: { id: true, name: true },
        });
        if (other) {
          throw alreadyExists(
            `Organization already has a default time tracking policy: "${other.name}"`
          );
        }
      }
      return tx.timeTrackingPolicies.update({
        where: { id: existing.id },
        data: {
          name,
          description: req.description ? String(req.description).trim() : null,
          status,
          isDefault,
          sources,
          captureConfig: sections.capture,
          regularisationConfig: sections.regularisation,
          remoteConfig: sections.remote,
          webConfig: sections.web,
          approvalConfig: sections.approval,
          updatedAt: new Date(),
        },
      });
    });

    cb(null, {
      policy: toApiPolicy(policy),
      message: "Time tracking policy updated",
      success: true,
    });
  }),

  /* ------------------------- SECTION UPDATE (wizard) --------------------- */
  // Section-by-section persistence: validates ONLY the submitted section and
  // writes ONLY its own JSON column (single-field Prisma update). Every other
  // section, all root fields (name/description/status/is_default/sources)
  // and organization ownership are preserved untouched. updatedAt advances.
  UpdateTimeTrackingPolicySection: wrapHandler(async (call, cb) => {
    const req = call.request;
    const organizationId = req.organization_id;
    if (!organizationId) throw invalid("organization_id is required");
    assertObjectId(req.policy_id, "policy_id");

    const section = typeof req.section === "string" ? req.section.trim() : "";
    if (!Object.hasOwn(SECTION_COLUMNS, section)) {
      throw invalid(`section: must be one of ${Object.keys(SECTION_COLUMNS).join(", ")}`);
    }
    if (!req.section_json) {
      throw invalid(`section_json: required for section "${section}"`);
    }

    const existing = await prisma.timeTrackingPolicies.findFirst({
      where: { id: req.policy_id, organizationId, deletedAt: null },
    });
    if (!existing) throw notFound("Time tracking policy not found");

    // Strict Zod contract for THIS section only (conditional rules included).
    const parsed = parseSectionJson(section, req.section_json);

    // Same IP-network rule as the full update: validated when (and only when)
    // the web section is the submitted one.
    if (section === "web") {
      await validateIpNetworks(organizationId, parsed.selectedIpNetworkIds);
    }

    const policy = await prisma.timeTrackingPolicies.update({
      where: { id: existing.id },
      data: { [SECTION_COLUMNS[section]]: parsed, updatedAt: new Date() },
    });

    cb(null, {
      policy: toApiPolicy(policy),
      message: `Time tracking policy "${section}" section updated`,
      success: true,
    });
  }),

  /* ------------------------------------------------ GET ------------------ */
  GetTimeTrackingPolicy: wrapHandler(async (call, cb) => {
    const { policy_id, organization_id } = call.request;
    if (!organization_id) throw invalid("organization_id is required");
    assertObjectId(policy_id, "policy_id");

    const policy = await prisma.timeTrackingPolicies.findFirst({
      where: { id: policy_id, organizationId: organization_id, deletedAt: null },
    });
    if (!policy) throw notFound("Time tracking policy not found");

    cb(null, { policy: toApiPolicy(policy), message: "ok", success: true });
  }),

  /* ------------------------------------------------ LIST ----------------- */
  ListTimeTrackingPolicies: wrapHandler(async (call, cb) => {
    const { organization_id } = call.request;
    if (!organization_id) throw invalid("organization_id is required");

    const policies = await prisma.timeTrackingPolicies.findMany({
      where: { organizationId: organization_id, deletedAt: null },
      orderBy: { createdAt: "desc" },
    });

    cb(null, {
      policies: policies.map((p) => toApiPolicy(p)),
      message: "ok",
      success: true,
    });
  }),

  /* ------------------------------------------------ ARCHIVE -------------- */
  ArchiveTimeTrackingPolicy: wrapHandler(async (call, cb) => {
    const { policy_id, organization_id } = call.request;
    if (!organization_id) throw invalid("organization_id is required");
    assertObjectId(policy_id, "policy_id");

    const existing = await prisma.timeTrackingPolicies.findFirst({
      where: { id: policy_id, organizationId: organization_id, deletedAt: null },
    });
    if (!existing) throw notFound("Time tracking policy not found");

    const policy = await prisma.timeTrackingPolicies.update({
      where: { id: existing.id },
      data: {
        status: "ARCHIVED",
        isDefault: false, // an archived policy can no longer be the default
        deletedAt: new Date(),
        updatedAt: new Date(),
      },
    });

    cb(null, {
      policy: toApiPolicy(policy),
      message: "Time tracking policy archived",
      success: true,
    });
  }),

  /* ------------------------------------------------ ASSIGN --------------- */
  AssignTimeTrackingPolicy: wrapHandler(async (call, cb) => {
    const req = call.request;
    const organizationId = req.organization_id;
    if (!organizationId) throw invalid("organization_id is required");
    assertObjectId(req.employee_id, "employee_id");
    assertObjectId(req.policy_id, "policy_id");

    // Employee must be a member of THIS organization. Checked FIRST so a
    // foreign/unknown employee is always 404 regardless of the policy state.
    const employee = await prisma.organizationEmployees.findFirst({
      where: { id: req.employee_id, organizationId, deletedAt: null },
      select: { id: true },
    });
    if (!employee) {
      throw employeesNotFound([req.employee_id]);
    }

    // Locked rule 1: policy must belong to THIS organization and be ACTIVE.
    await requireAssignablePolicy(organizationId, req.policy_id);

    const { effectiveFrom, effectiveTo } = parseAssignDates(req);

    // Overlap rules + auto-close + create ALL run inside the transaction
    // (Phase 3: the overlap validation no longer happens outside it).
    const assignment = await prisma.$transaction((tx) =>
      assignEmployeeInTx(tx, {
        organizationId,
        policyId: req.policy_id,
        employeeId: req.employee_id,
        effectiveFrom,
        effectiveTo,
      })
    );

    cb(null, {
      assignment: toApiAssignment(assignment),
      message: "Policy assigned",
      success: true,
    });
  }),

  /* -------------------------------- BULK ASSIGN -------------------------- */
  // Phase 3 — atomic bulk assignment (locked rule 9): the whole batch is
  // validated, then created inside ONE transaction. Any conflict throws and
  // rolls back every row — there is NO partial success, and each employee's
  // overlap re-check happens inside that same transaction.
  BulkAssignTimeTrackingPolicy: wrapHandler(async (call, cb) => {
    const req = call.request;
    const organizationId = req.organization_id;
    if (!organizationId) throw invalid("organization_id is required");
    assertObjectId(req.policy_id, "policy_id");

    const rawIds = Array.isArray(req.employee_ids) ? req.employee_ids : [];
    const employeeIds = [...new Set(rawIds.map((id) => String(id)))];
    if (employeeIds.length === 0) {
      throw invalid("employee_ids: at least one employee is required");
    }
    employeeIds.forEach((id) => assertObjectId(id, "employee_ids"));

    const { effectiveFrom, effectiveTo } = parseAssignDates(req);

    // Target policy: must exist in this org AND be ACTIVE (locked rule 1).
    await requireAssignablePolicy(organizationId, req.policy_id);

    // EVERY employee must belong to this organization — validated for the
    // whole batch BEFORE anything is written (locked rule 10).
    const members = await prisma.organizationEmployees.findMany({
      where: { id: { in: employeeIds }, organizationId, deletedAt: null },
      select: { id: true },
    });
    const found = new Set(members.map((e) => e.id));
    const missing = employeeIds.filter((id) => !found.has(id));
    if (missing.length) throw employeesNotFound(missing);

    // One logical operation: any throw (overlap, duplicate, ...) aborts the
    // transaction and leaves ZERO rows created.
    let assignedCount = 0;
    await prisma.$transaction(
      async (tx) => {
        for (const employeeId of employeeIds) {
          await assignEmployeeInTx(tx, {
            organizationId,
            policyId: req.policy_id,
            employeeId,
            effectiveFrom,
            effectiveTo,
          });
          assignedCount += 1;
        }
      },
      // Larger batches need more headroom than the 5s interactive default.
      { timeout: 30_000, maxWait: 10_000 }
    );

    cb(null, {
      assigned_count: assignedCount,
      message: `${assignedCount} employee(s) assigned`,
      success: true,
    });
  }),

  /* ------------------------------------------------ LIST ASSIGNMENTS ----- */
  ListTimeTrackingPolicyAssignments: wrapHandler(async (call, cb) => {
    const req = call.request;
    const organizationId = req.organization_id;
    if (!organizationId) throw invalid("organization_id is required");

    const where = {
      organizationId,
      deletedAt: null,
      ...(req.policy_id ? { policyId: assertObjectId(req.policy_id, "policy_id") } : {}),
      ...(req.employee_id ? { employeeId: assertObjectId(req.employee_id, "employee_id") } : {}),
    };

    const assignments = await prisma.timeTrackingPolicyAssignments.findMany({
      where,
      orderBy: { effectiveFrom: "desc" },
    });

    cb(null, {
      assignments: assignments.map((a) => toApiAssignment(a)),
      message: "ok",
      success: true,
    });
  }),

  /* ------------------------------------------------ RESOLVE -------------- */
  ResolveTimeTrackingPolicy: wrapHandler(async (call, cb) => {
    const req = call.request;
    const organizationId = req.organization_id;
    if (!organizationId) throw invalid("organization_id is required");
    if (!req.employee_id) throw invalid("employee_id is required");
    assertObjectId(req.employee_id, "employee_id");

    const result = await resolveTimeTrackingPolicy({
      employeeId: req.employee_id,
      organizationId,
      date: req.date && req.date !== "" ? req.date : null,
    });

    if (result.reason === RESOLVE_REASON.EMPLOYEE_NOT_FOUND) {
      throw notFound("Employee not found in organization");
    }

    const resolved = result.reason !== RESOLVE_REASON.NONE;
    cb(null, {
      resolved,
      reason: result.reason,
      policy: toApiPolicy(result.policy),
      assignment_id: result.assignment ? result.assignment.id : "",
      message: resolved
        ? `Resolved via ${result.reason}`
        : "No applicable time tracking policy",
      success: true,
    });
  }),
};

// Re-exported for reuse by later phases / tests.
export { parseDateOnly, formatDateOnly, todayDateOnly };
