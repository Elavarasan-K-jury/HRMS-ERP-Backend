/**
 * Canonical shift-assignment coverage resolution (Phase 4B-0).
 *
 * This module is the SINGLE date-aware shift-assignment resolver shared by the
 * shift-assignment service (Move / Change / Swap / Rotate covering lookups)
 * and the attendance service (shift resolution for an attendance work date).
 *
 * Coverage rule (the rule Move/Change/Swap/Rotate already used):
 *   An assignment covers business date D (a calendar day) iff
 *     validFrom < D+1day (UTC)  AND  (validTo == null  OR  validTo >= D (UTC))
 *   i.e. calendar-date inclusive on both ends; open-ended = validTo null.
 *
 * Date conventions encoded here (see Phase 4B-0 report):
 *   - "Business date" = YYYY-MM-DD string, parsed to UTC midnight
 *     (parseBusinessDate) — same convention Move/Change/Swap/Rotate use.
 *   - Work-date INSTANTS (Attendance.date is stored at server-local midnight)
 *     must be converted to their LOCAL calendar key first (workDateKey) so a
 *     row for work day 2026-10-12 (stored as 2026-10-11T18:30:00Z under
 *     IST/UTC+05:30) resolves against business date 2026-10-12.
 *   - Assignment validFrom/validTo boundaries are date-granular (UTC
 *     midnight); validTo marks the LAST covered business date.
 *
 * The resolver never mutates anything: it is a read-only covering-assignment
 * lookup. Move/Change/Swap/Rotate keep their in-transaction re-verifications
 * and split/close writes exactly as before — only the duplicated inline
 * where-clause was extracted here.
 */

const BUSINESS_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** YYYY-MM-DD -> Date at UTC midnight (invalid calendar dates rejected). */
export function parseBusinessDate(value) {
  if (!value || !BUSINESS_DATE_RE.test(value)) return null;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null; // e.g. 2026-02-30
  }
  return dt;
}

/** Add N days in UTC (date arithmetic, immune to DST). */
export function addUtcDays(date, days) {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

/** Local calendar date key (YYYY-MM-DD) for a work-date instant. */
export function workDateKey(date) {
  const d = new Date(date);
  const p = (v) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Prisma where-clause for "assignments covering business date D".
 * `employeeId` may be a single id string or an operator object such as
 * `{ in: [...] }` (Rotate resolves a whole org at once).
 * Throws on a malformed businessDate (programming error — callers pass
 * already-validated keys).
 */
export function coveringAssignmentWhere({ employeeId, businessDate }) {
  const dayStart = parseBusinessDate(businessDate);
  if (!dayStart) {
    throw new Error(
      `coveringAssignmentWhere: businessDate must be YYYY-MM-DD, got ${businessDate}`
    );
  }
  const dayEnd = addUtcDays(dayStart, 1);
  return {
    deletedAt: null,
    employeeId,
    validFrom: { lt: dayEnd },
    OR: [{ validTo: null }, { validTo: { gte: dayStart } }],
  };
}

/** Deterministic winner when several rows match (latest validFrom first). */
export const COVERING_ASSIGNMENT_ORDER_BY = [
  { validFrom: "desc" },
  { createdAt: "desc" },
];

/**
 * Resolve the single assignment covering a business date for one employee.
 *   db             — a Prisma client or an active transaction client.
 *   organizationId — OPTIONAL org boundary. Assignment rows carry no
 *                    organizationId; the boundary is the employee's own
 *                    organization (assignment -> employee join), matching the
 *                    existing "employee must belong to the organization"
 *                    convention. Pass null/undefined to skip the join (the
 *                    mutation paths validate organizations separately and
 *                    keep their exact previous query shape).
 *   includeShift   — include the related Shifts row (attendance path).
 */
export async function resolveCoveringAssignment(
  db,
  { employeeId, organizationId, businessDate, includeShift = false }
) {
  const where = coveringAssignmentWhere({ employeeId, businessDate });
  return db.employeeShiftAssignment.findFirst({
    where: organizationId
      ? { ...where, employee: { organizationId, deletedAt: null } }
      : where,
    orderBy: COVERING_ASSIGNMENT_ORDER_BY,
    ...(includeShift ? { include: { shift: true } } : {}),
  });
}
