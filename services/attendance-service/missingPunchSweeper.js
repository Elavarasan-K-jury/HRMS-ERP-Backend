// ============================================================================
// Phase 2 — Missing clock-out sweeper (forgotten check-out safety net).
//
// Closes attendance sessions that were left open past their permitted
// duration, using RULE-DERIVED instants (never an invented employee punch):
//
//   systemCloseAt = min(
//     checkIn + shift.maxShiftDurationHours        (when configured),
//     start of (session business date + 2 days)    ("next-day behavior":
//                                                   the session may run into
//                                                   the next business day and
//                                                   any real checkout during
//                                                   that day still attaches)
//   )
//
// The closure is DISTINGUISHABLE from an employee punch: it writes a
// CHECK_OUT AttendanceLogs event with source "SYSTEM_AUTO_CLOSE", a null
// ipAddress and a null geoLocation, timestamped at systemCloseAt (not at
// sweep time) so the effective-hours session pairing stays correct.
//
// The operation is IDEMPOTENT: candidates are open rows only, and the close
// itself is a conditional update (checkOut still null) — a re-run, a
// concurrent sweep or a real checkout that won the race changes nothing.
// Raw punch history is never rewritten; only the row is closed.
//
// Configuration gap (REPORTED, not invented) — Phase 2.1 audit:
// Time Tracking Policy has NO missing-punch/cutoff fields today
// (capture_config is an empty strict schema; the regularisation section's
// pastDateCutoff fields are REQUEST-age cutoffs and are deliberately never
// reinterpreted as session-closure rules). So there is currently no
// authoritative org-wide "close incomplete sessions at HH:mm same-day /
// next-day" configuration. The authoritative in-schema knob is the per-shift
// maxShiftDurationHours (Shift Master; schema-only — not yet exposed in the
// Admin shift UI).
//
// DOCUMENTED ASSUMPTION (not silently assumed business rule): sessions are
// never closed on their OWN business day; the "+2 calendar days" boundary
// below is a compatibility SAFETY CAP that bounds how long a forgotten
// checkout may stay open (a real checkout during the next business day must
// still attach). The proposed TTP change — capture_config missing-punch
// fields (enabled flag, same-day/next-day cutoff time, max session hours) —
// is reported in the phase report and deliberately NOT implemented here.
//
// ATTENDANCE_MISSING_PUNCH_SWEEP=1 in the service environment enables the
// scheduled runs; without it the sweeper only runs when sweepMissingPunches()
// is called directly (tests). Keep it DISABLED against live data until the
// existing open sessions have been reviewed (phase report procedure).
// ============================================================================

import { prisma } from "@jury-hrms/db/client.js";
import {
  workDateKey,
  resolveCoveringAssignment,
} from "@jury-hrms/db/shiftCoverage.js";

/* ------------------------- timezone/business-date helpers -----------------
 * Kept in sync with the resolution order documented in server.js
 * (employee location → organization-level Locations →
 * ATTENDANCE_BUSINESS_TIMEZONE env → explicit host fallback). */
const HOST_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

function isValidTz(tz) {
  if (!tz || typeof tz !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function localDayKey(date) {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function tzOffsetAt(utcDate, tz) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p = dtf
    .formatToParts(utcDate)
    .reduce((a, part) => (a[part.type] = part.value, a), {});
  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour) % 24,
    Number(p.minute),
    Number(p.second)
  );
  return asUtc - utcDate.getTime();
}

function keyToInstant(key, tz) {
  const [y, m, d] = key.split("-").map(Number);
  if (!tz || tz === HOST_TZ) return new Date(y, m - 1, d).getTime();
  const naive = Date.UTC(y, m - 1, d);
  let ts = naive;
  for (let i = 0; i < 2; i++) {
    ts = naive - tzOffsetAt(new Date(ts), tz);
  }
  return ts;
}

function shiftKey(key, days) {
  const [y, m, d] = key.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

async function resolveAttendanceTimezone(employee, orgLocationCache) {
  try {
    let location = employee?.location ?? null;
    if (!location && employee?.locationId) {
      location = await prisma.locations.findFirst({
        where: { id: employee.locationId },
      });
    }
    if (isValidTz(location?.timezone)) return location.timezone;

    if (!orgLocationCache.has(employee.organizationId)) {
      orgLocationCache.set(
        employee.organizationId,
        await prisma.locations.findFirst({
          where: {
            entityType: "organization",
            entityId: employee.organizationId,
            deletedAt: null,
          },
        })
      );
    }
    const orgLocation = orgLocationCache.get(employee.organizationId);
    if (isValidTz(orgLocation?.timezone)) return orgLocation.timezone;

    if (isValidTz(process.env.ATTENDANCE_BUSINESS_TIMEZONE)) {
      return process.env.ATTENDANCE_BUSINESS_TIMEZONE;
    }
  } catch (error) {
    console.log(`[missingPunchSweeper] resolveTimezone(${employee?.id})`, error);
  }
  // Explicit (warned, never silent) host compatibility fallback — mirrors
  // server.js resolveAttendanceTimezone; see the Phase 2.1 report.
  if (!warnedHostFallback.has(employee?.organizationId)) {
    warnedHostFallback.add(employee?.organizationId);
    console.warn(
      `[missingPunchSweeper] no configured timezone resolved for org ${employee?.organizationId}; using host timezone ${HOST_TZ} as the explicit compatibility fallback. Set Locations.timezone or ATTENDANCE_BUSINESS_TIMEZONE.`
    );
  }
  return HOST_TZ;
}
const warnedHostFallback = new Set();
/* ------------------------------------------------------------------------ */

/**
 * Close every open attendance session whose permitted duration has elapsed.
 * Options:
 *   - now: evaluation instant (default Date.now()).
 *   - employeeIds: optional scope (used by tests to stay fixture-isolated;
 *     the production schedule calls it unscoped).
 * Returns a summary (for logs/tests); safe to call concurrently/repeatedly.
 */
export async function sweepMissingPunches({ now = new Date(), employeeIds = null } = {}) {
  const summary = { scanned: 0, closed: 0, skipped: 0, errors: 0 };
  const orgLocationCache = new Map();

  // Candidates: open sessions only (checkIn set, checkOut null). The query
  // is deliberately unbounded by date — every open session is evaluated
  // against its OWN business date, timezone and shift configuration below.
  const openRows = await prisma.attendance.findMany({
    where: {
      deletedAt: null,
      checkIn: { not: null },
      checkOut: null,
      ...(employeeIds ? { employeeId: { in: employeeIds } } : {}),
    },
    include: {
      employee: { include: { location: true } },
    },
    orderBy: { date: "asc" },
  });
  summary.scanned = openRows.length;

  for (const row of openRows) {
    try {
      const employee = row.employee;
      if (!employee || employee.deletedAt) {
        summary.skipped++; // never touch soft-deleted employees' data
        continue;
      }

      const tz = await resolveAttendanceTimezone(employee, orgLocationCache);
      // Attendance.date stores the business-date calendar key as a
      // server-local-midnight instant (workDateKey convention).
      const sessionKey = workDateKey(row.date);

      // Permitted duration bound (per-shift, schema-configurable).
      let maxSessionHours = null;
      try {
        const assignment = await resolveCoveringAssignment(prisma, {
          employeeId: row.employeeId,
          organizationId: row.organizationId,
          businessDate: sessionKey,
          includeShift: true,
        });
        maxSessionHours = Number(assignment?.shift?.maxShiftDurationHours) || null;
      } catch (e) {
        console.log(`[missingPunchSweeper] shift(${row.id})`, e);
      }

      // DOCUMENTED ASSUMPTION boundary (see header): the session business
      // date + 2 days — a compatibility safety cap, NOT an authoritative
      // business cutoff (TTP has no missing-punch cutoff configuration yet;
      // reported gap). Combined with the per-shift max duration:
      // systemCloseAt = min(checkIn + maxShiftDurationHours, session + 2d).
      const boundaryInstant = keyToInstant(shiftKey(sessionKey, 2), tz);
      const maxInstant = maxSessionHours
        ? new Date(row.checkIn).getTime() + maxSessionHours * 3600e3
        : Infinity;
      const systemCloseAt = new Date(
        Math.min(boundaryInstant, maxInstant)
      );

      if (now.getTime() < systemCloseAt.getTime()) {
        summary.skipped++; // still within the permitted session duration
        continue;
      }

      // Idempotent close: only a row that is still open may be closed (a
      // real checkout or a concurrent sweep may have won the race).
      const closed = await prisma.attendance.updateMany({
        where: { id: row.id, checkOut: null, deletedAt: null },
        data: { checkOut: systemCloseAt },
      });
      if (closed.count === 0) {
        summary.skipped++;
        continue;
      }

      // Distinguishable system-generated closure event: no employee punch,
      // no client IP, no geo — source marks the origin, createdAt is the
      // RULE-DERIVED closure instant (not sweep time) so the session
      // pairing for effective hours stays correct.
      await prisma.attendanceLogs.create({
        data: {
          deletedAt: null,
          attendanceId: row.id,
          type: "CHECK_OUT",
          ipAddress: null,
          geoLocation: null,
          source: "SYSTEM_AUTO_CLOSE",
          createdAt: systemCloseAt,
        },
      });

      // Persist final metrics for the now-closed session. If this fails the
      // closure itself already stands (same contract as the punch path: the
      // event is written, metric persistence may be retried via Recompute).
      try {
        // Inline recompute for the closed row — deliberately NOT importing
        // server.js (ESM cycle would execute its top-level main() and boot a
        // second gRPC server). Mirrors computeAttendanceStatus for the
        // closed-session case: gross from first check-in to the closure
        // instant, effective from REAL punch-log pairing (the
        // SYSTEM_AUTO_CLOSE event is EXCLUDED — it is never worked time),
        // raw late for FIXED shifts, and Shift-Master-derived required
        // hours for status classification (Phase 2.1: no legacy
        // AttendancePolicies thresholds remain anywhere in this path).
        const updatedRow = { ...row, checkOut: systemCloseAt };
        const metrics = await deriveClosedMetrics(updatedRow, tz);
        await prisma.attendance.update({
          where: { id: row.id },
          data: metrics,
        });
      } catch (e) {
        console.log(`[missingPunchSweeper] metrics(${row.id})`, e);
      }

      summary.closed++;
      console.log(
        `[missingPunchSweeper] auto-closed attendance ${row.id} (employee ${row.employeeId}) at ${systemCloseAt.toISOString()} via SYSTEM_AUTO_CLOSE`
      );
    } catch (e) {
      summary.errors++;
      console.error(`[missingPunchSweeper] row(${row.id})`, e);
    }
  }

  return summary;
}

/* Final metrics for a closed row — mirrors server.js computeAttendanceStatus
 * for the closed-session case (gross from first check-in to the closure
 * instant, effective from REAL CHECK_IN/CHECK_OUT log pairing — the
 * SYSTEM_AUTO_CLOSE event is excluded and never counts as worked time —,
 * raw late minutes for FIXED shifts, and Shift-Master-derived required
 * effective hours for status classification). No legacy AttendancePolicies
 * thresholds are consulted anywhere (Phase 2.1). */
async function deriveClosedMetrics(row, tz) {
  const checkIn = new Date(row.checkIn);
  const checkOut = new Date(row.checkOut);
  const grossMinutes = Math.max(
    0,
    (checkOut.getTime() - checkIn.getTime()) / 60000
  );

  let effectiveMinutes = 0;
  let openIn = null;
  const logs = await prisma.attendanceLogs.findMany({
    where: { deletedAt: null, attendanceId: row.id },
    orderBy: { createdAt: "asc" },
  });
  for (const log of logs) {
    // Rule-derived closures are not employee punches — never worked time
    // (mirrors server.js computeAttendanceStatus pairing).
    if (log.source === "SYSTEM_AUTO_CLOSE") continue;
    if (log.type === "CHECK_IN") {
      openIn = log.createdAt;
    } else if (log.type === "CHECK_OUT" && openIn) {
      effectiveMinutes += (log.createdAt - openIn) / 60000;
      openIn = null;
    }
  }

  // Single shift resolution — feeds BOTH the raw-late metric and the
  // required-hours classification below.
  let shift = null;
  try {
    const assignment = await resolveCoveringAssignment(prisma, {
      employeeId: row.employeeId,
      organizationId: row.organizationId,
      businessDate: workDateKey(row.date),
      includeShift: true,
    });
    shift = assignment?.shift || null;
  } catch (e) {
    console.log(`[missingPunchSweeper] shift(${row.id})`, e);
  }

  let lateMinutes = 0;
  if (
    shift &&
    String(shift.shiftType || "FIXED").toUpperCase() === "FIXED" &&
    shift.startTime
  ) {
    const shiftStartMin =
      shift.startTime.getUTCHours() * 60 + shift.startTime.getUTCMinutes();
    let checkInMin;
    if (!tz || tz === HOST_TZ) {
      checkInMin = checkIn.getHours() * 60 + checkIn.getMinutes();
    } else {
      const off = tzOffsetAt(checkIn, tz);
      const d = new Date(checkIn.getTime() + off);
      checkInMin = d.getUTCHours() * 60 + d.getUTCMinutes();
    }
    const diff = checkInMin - shiftStartMin;
    if (diff > 0) lateMinutes = diff;
  }

  // Classification mirrors server.js computeAttendanceStatus (closed-row
  // case): REGULARISED is preserved; holiday and weekly-off outrank the
  // metric thresholds; a closed row always has punches so the leave/PENDING
  // branch never applies here. Thresholds come from Shift Master required
  // effective hours (gross − break, canonical calculateEffectiveHours
  // parity); when unresolvable the documented presence-based fallback
  // applies. See the server.js classification block for the full contract.
  const requiredMinutes = requiredEffectiveMinutes(shift);
  let status = row.status || "PENDING";
  if (status !== "REGULARISED") {
    if (row.isHoliday) {
      status = "HOLIDAY";
    } else {
      const weeklyOffDay = await getWeeklyOffForDate(row.employeeId, row.date);
      if (weeklyOffDay) {
        status =
          weeklyOffDay.type === "FIRST_HALF" ||
          weeklyOffDay.type === "SECOND_HALF"
            ? "HALF_DAY"
            : "WEEKLY_OFF";
      } else if (requiredMinutes !== null) {
        if (effectiveMinutes >= requiredMinutes) {
          status = "PRESENT";
        } else if (effectiveMinutes >= requiredMinutes / 2) {
          status = "HALF_DAY";
        } else if (lateMinutes > 0) {
          status = "LATE";
        } else {
          status = "ABSENT";
        }
      } else {
        if (effectiveMinutes > 0) {
          status = "PRESENT";
        } else if (lateMinutes > 0) {
          status = "LATE";
        } else {
          status = "ABSENT";
        }
      }
    }
  }

  return {
    grossHours: grossMinutes / 60,
    effectiveHours: effectiveMinutes / 60,
    lateArrivalMinutes: lateMinutes,
    status,
  };
}

/* Required effective MINUTES — mirror of server.js requiredEffectiveMinutes
 * (this module cannot import server.js without booting a second gRPC
 * server). Canonical Shift Master effective-hours contract: gross − break/60
 * in 2dp hours (shift-service calculateEffectiveHours parity). Null when
 * unresolvable (no shift / no gross hours / inconsistent break >= gross). */
function requiredEffectiveMinutes(shift) {
  if (!shift) return null;
  const gross = Number(shift.grossHours);
  if (!Number.isFinite(gross) || gross <= 0) return null;
  const breakRaw = Number(shift.breakMinutes);
  const breakMin = Number.isFinite(breakRaw) && breakRaw > 0 ? breakRaw : 0;
  const effHours = Math.round((gross - breakMin / 60) * 100) / 100;
  const effMinutes = Math.round(effHours * 60);
  return effMinutes > 0 ? effMinutes : null;
}

/* Weekly-off lookup — mirrors server.js getWeeklyOffForDate (sole source of
 * truth: EmployeeWeeklyOffAssignment). */
async function getWeeklyOffForDate(employeeId, date) {
  try {
    const dayOfWeek = date
      .toLocaleDateString("en-US", { weekday: "long" })
      .toUpperCase();

    const assignment = await prisma.employeeWeeklyOffAssignment.findFirst({
      where: {
        deletedAt: null,
        employeeId,
        effectiveFrom: { lte: date },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: date } }],
      },
      include: { weeklyOffPolicy: true },
    });

    if (!assignment?.weeklyOffPolicy?.offDays) return null;
    const offDays = assignment.weeklyOffPolicy.offDays;
    if (!Array.isArray(offDays)) return null;
    return offDays.find((d) => d.day === dayOfWeek) || null;
  } catch (error) {
    console.log(`[missingPunchSweeper] weeklyOff(${employeeId})`, error);
    return null;
  }
}
