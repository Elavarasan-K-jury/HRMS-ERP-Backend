// ============================================================================
// Phase 1 — Time Tracking Policy resolution foundation.
//
// resolveTimeTrackingPolicy(employeeId, organizationId, date) answers:
//   1. active employee assignment for the requested date  -> ASSIGNMENT
//   2. otherwise organization default policy              -> ORG_DEFAULT
//   3. otherwise no policy                                -> NONE
//
// Rules:
//   - ALWAYS organization-scoped: employee must belong to organizationId and
//     every query carries the organizationId predicate. A policy from another
//     organization can never resolve.
//   - Phase 3 (locked rule 2): ONLY ACTIVE policies resolve — a DRAFT or
//     ARCHIVED assignment policy and a DRAFT default are skipped (assignment
//     falls through to the default, default falls through to NONE).
//   - NO fallback policy is ever created in the database. "No applicable
//     policy" is an explicit result the caller must handle.
//   - Dates are date-only values stored/compared at local midnight, matching
//     the HRMS-wide date convention (Attendance.date, shift validFrom, ...).
// ============================================================================

import { prisma } from "@jury-hrms/db/client.js";

/* --------------------------- date-only helpers --------------------------- */

/** "YYYY-MM-DD" -> Date at local midnight (null when invalid). */
export function parseDateOnly(value) {
  if (typeof value !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const date = new Date(y, mo - 1, d, 0, 0, 0, 0);
  // Reject overflow dates like 2026-02-31
  if (
    date.getFullYear() !== y ||
    date.getMonth() !== mo - 1 ||
    date.getDate() !== d
  ) {
    return null;
  }
  return date;
}

/** Date -> "YYYY-MM-DD" (local). */
export function formatDateOnly(date) {
  const d = new Date(date);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Today at local midnight. */
export function todayDateOnly() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
}

/* ----------------------------- resolution -------------------------------- */

export const RESOLVE_REASON = {
  ASSIGNMENT: "ASSIGNMENT",
  ORG_DEFAULT: "ORG_DEFAULT",
  NONE: "NONE",
  EMPLOYEE_NOT_FOUND: "EMPLOYEE_NOT_FOUND",
};

/**
 * @param {{ employeeId: string, organizationId: string, date?: string|Date|null }} params
 * @returns {Promise<{
 *   reason: 'ASSIGNMENT'|'ORG_DEFAULT'|'NONE'|'EMPLOYEE_NOT_FOUND',
 *   policy: object|null,
 *   assignment: object|null,
 *   date: Date
 * }>}
 */
export async function resolveTimeTrackingPolicy({
  employeeId,
  organizationId,
  date,
}) {
  const resolvedDate =
    date instanceof Date ? date : parseDateOnly(date) || todayDateOnly();

  // 1) Employee must exist INSIDE the requested organization (membership is
  //    validated against the trusted employee record, never client input).
  const employee = await prisma.organizationEmployees.findFirst({
    where: {
      id: employeeId,
      organizationId,
      deletedAt: null,
    },
    select: { id: true },
  });
  if (!employee) {
    return {
      reason: RESOLVE_REASON.EMPLOYEE_NOT_FOUND,
      policy: null,
      assignment: null,
      date: resolvedDate,
    };
  }

  // 2) Active assignment on the requested date (latest effectiveFrom wins).
  const assignment = await prisma.timeTrackingPolicyAssignments.findFirst({
    where: {
      organizationId,
      employeeId,
      deletedAt: null,
      effectiveFrom: { lte: resolvedDate },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: resolvedDate } }],
    },
    orderBy: { effectiveFrom: "desc" },
  });

  if (assignment) {
    // Assignment's policy must still exist, belong to the same org AND be
    // ACTIVE (Phase 3, locked rule 2): a DRAFT/ARCHIVED policy must never be
    // resolved for attendance use — a stale or inactive assignment falls
    // through to the organization default instead.
    const policy = await prisma.timeTrackingPolicies.findFirst({
      where: {
        id: assignment.policyId,
        organizationId,
        deletedAt: null,
        status: "ACTIVE",
      },
    });
    if (policy) {
      return {
        reason: RESOLVE_REASON.ASSIGNMENT,
        policy,
        assignment,
        date: resolvedDate,
      };
    }
    // Stale assignment (policy archived/deleted) or non-ACTIVE policy
    // (draft/deactivated) -> fall through to default.
  }

  // 3) Organization default policy — also ACTIVE-only (locked rule 2):
  //    a DRAFT default never resolves, even though it holds the default flag.
  const defaultPolicy = await prisma.timeTrackingPolicies.findFirst({
    where: {
      organizationId,
      deletedAt: null,
      isDefault: true,
      status: "ACTIVE",
    },
    orderBy: { createdAt: "desc" },
  });
  if (defaultPolicy) {
    return {
      reason: RESOLVE_REASON.ORG_DEFAULT,
      policy: defaultPolicy,
      assignment: null,
      date: resolvedDate,
    };
  }

  // 4) No applicable policy — explicit result, no silent fallback creation.
  return {
    reason: RESOLVE_REASON.NONE,
    policy: null,
    assignment: null,
    date: resolvedDate,
  };
}
