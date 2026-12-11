import { grpc, loadProto } from "@jury-hrms/proto";
import { prisma } from "@jury-hrms/db/client.js";
// Phase 4B-0: canonical date-aware shift-assignment resolution shared with
// the shift-assignment service (covering(D) rule + deterministic ordering).
import {
  resolveCoveringAssignment,
  workDateKey,
} from "@jury-hrms/db/shiftCoverage.js";
import { enqueueAttendanceReport } from "./attendanceReport.worker.js";
// Phase 1 — Time Tracking Policy foundation (new attendance flow).
import { timeTrackingPolicyImpl } from "./timeTrackingPolicy.js";
import { penalizationPolicyImpl } from "./penalizationPolicy.js";
// Phase 1 — TTP is the SINGLE source of truth for WEB punch eligibility
// (sources / webClockIn / web_config IP allowlist). Replaces the legacy
// enforceNetworkPolicy + enforceGeoFence calls on the CheckIn/CheckOut path.
import { enforceWebPunchPolicy } from "./webPunchPolicy.js";
// Biometric punches: TTP BIO_METRIC source gate + device timestamp validation.
import {
  BIOMETRIC_SOURCE,
  isBiometricSource,
  resolveDevicePunchAt,
  enforceBiometricPunchPolicy,
} from "./biometricPunchPolicy.js";
// Phase 2 — forgotten clock-out safety net (idempotent auto-close of open
// sessions past their permitted duration; opt-in scheduling in main()).
import { sweepMissingPunches } from "./missingPunchSweeper.js";
// Frequency-aware weekly-off resolver (honours 1st/3rd Saturday style rules).
import { getWeeklyOffForDate } from "./weeklyOff.js";
// Phase 2.1 — legacy AttendancePolicies decoupling: the engine no longer
// queries AttendancePolicies anywhere (thresholds removed from
// computeAttendanceStatus and the sweeper; classification derives from
// Shift Master required hours). The AttendancePolicy/NetworkPolicy CRUD
// handlers below remain as the Admin configuration API (external consumer,
// migration plan reported) but are NOT consulted by any punch/recompute/
// sweep decision.
import dotenv from 'dotenv';
dotenv.config();

const PORT = Number(process.env.ATTENDANCE_SERVICE_PORT || 5062);
const attendanceProto = loadProto("attendance");
const timeTrackingPolicyProto = loadProto("time_tracking_policy");
const penalizationPolicyProto = loadProto("penalization_policy");

/* ===========================
   Helper: parse ISO date/time
=========================== */
function parseDate(value) {
  if (!value) return null;
  const d = new Date(value);
  return isNaN(d) ? null : d;
}

/* Date-only (strip time) */
function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}
function endOfDay(date) {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d;
}
function localDayKey(date) {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/* ============================================================================
 * Phase 2 — Business date & timezone (single convention for attendance).
 *
 * A punch's BUSINESS DATE is the calendar date of the punch instant in the
 * applicable organization/location timezone — never an implicit backend-host
 * assumption. Resolution order (explicit, documented):
 *   1. the employee's assigned Locations.timezone
 *   2. the organization-level Locations record (entity_type='organization')
 *   3. ATTENDANCE_BUSINESS_TIMEZONE env (deployment-wide override)
 *   4. the server host timezone — EXPLICIT last-resort fallback so
 *      deployments without any configured timezone keep the pre-Phase-2
 *      behavior instead of silently flipping to UTC.
 *
 * Storage convention is unchanged: Attendance.date keeps encoding the
 * business-date CALENDAR KEY as a server-local-midnight instant (the
 * convention packages/db/shiftCoverage.js workDateKey() already reads), so
 * shift-assignment coverage resolution stays byte-compatible.
 * ========================================================================== */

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

/* tz offset (ms) of `tz` at instant `utcDate` */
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

/* Calendar key ('YYYY-MM-DD') of `instant` as seen in `tz`. */
function zonedKey(instant, tz) {
  if (!tz || tz === HOST_TZ) return localDayKey(instant);
  const off = tzOffsetAt(instant, tz);
  return localDayKey(new Date(instant.getTime() + off));
}

/* Instant (ms) of `key` 00:00 in `tz` (two-pass offset solve; DST-safe). */
function keyToInstant(key, tz) {
  const [y, m, d] = key.split("-").map(Number);
  const naive = Date.UTC(y, m - 1, d);
  if (!tz || tz === HOST_TZ) return new Date(y, m - 1, d).getTime();
  let ts = naive;
  for (let i = 0; i < 2; i++) {
    ts = naive - tzOffsetAt(new Date(ts), tz);
  }
  return ts;
}

/* Calendar-key arithmetic ('YYYY-MM-DD' ± days). */
function shiftKey(key, days) {
  const [y, m, d] = key.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

/* Business-date row instant (storage convention: server-local midnight). */
function businessDateInstant(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
}

/* Previous business-date row instant (for overnight session lookup). */
function previousBusinessDateInstant(key) {
  return businessDateInstant(shiftKey(key, -1));
}

/* Phase 2.1 — loud (never silent) host fallback: the host timezone is used
 * ONLY as the documented compatibility fallback when no employee/org/env
 * timezone is configured, and every distinct fallback context warns once so
 * operators can configure Locations.timezone or ATTENDANCE_BUSINESS_TIMEZONE.
 * Switching this fallback to UTC would shift historical business-date keys
 * for after-midnight punches, so the compatibility value is kept deliberately
 * (pre-Phase-2 behavior) — see the phase report. */
const _hostFallbackWarned = new Set();
function hostFallback(context) {
  if (!_hostFallbackWarned.has(context)) {
    _hostFallbackWarned.add(context);
    console.warn(
      `[attendance] no configured timezone resolved for ${context}; using host timezone ${HOST_TZ} as the explicit compatibility fallback. Set Locations.timezone (employee or organization) or ATTENDANCE_BUSINESS_TIMEZONE to make the business timezone explicit.`
    );
  }
  return HOST_TZ;
}

/* Resolve the attendance timezone for an employee (see block comment). */
async function resolveAttendanceTimezone(employee) {
  try {
    // 1. employee's assigned location
    let location = employee?.location ?? null;
    if (!location && employee?.locationId) {
      location = await prisma.locations.findFirst({
        where: { id: employee.locationId },
      });
    }
    if (isValidTz(location?.timezone)) return location.timezone;

    // 2. organization-level location record
    const orgLocation = await prisma.locations.findFirst({
      where: {
        entityType: "organization",
        entityId: employee.organizationId,
        deletedAt: null,
      },
    });
    if (isValidTz(orgLocation?.timezone)) return orgLocation.timezone;

    // 3. deployment-wide override
    if (isValidTz(process.env.ATTENDANCE_BUSINESS_TIMEZONE)) {
      return process.env.ATTENDANCE_BUSINESS_TIMEZONE;
    }
  } catch (error) {
    console.log(
      `resolveAttendanceTimezone(${employee?.id})`,
      error
    );
  }
  // 4. explicit host fallback (pre-Phase-2 behavior) — warned, never silent
  return hostFallback(employee?.organizationId || "unknown-org");
}

/* Minutes since local midnight of `instant` as seen in `tz` (wall clock). */
function zonedMinutesOfDay(instant, tz) {
  if (!tz || tz === HOST_TZ) {
    const d = new Date(instant);
    return d.getHours() * 60 + d.getMinutes();
  }
  const off = tzOffsetAt(instant, tz);
  const d = new Date(instant.getTime() + off);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/* Canonical shift time-of-day in minutes — Shifts.startTime/endTime are
 * stored as 1970-01-01 UTC-encoded instants (shift-service parseHmToDate),
 * so the UTC accessors are the only correct read (never local getHours:
 * that is the historical +05:30 lateness skew). */
function shiftMinutesOfDay(shiftTime) {
  if (!shiftTime) return null;
  return shiftTime.getUTCHours() * 60 + shiftTime.getUTCMinutes();
}

/* ===========================
   Required-hours helper (Phase 2.1)
   The legacy getActiveAttendancePolicy + AttendancePolicies thresholds that
   used to feed computeAttendanceStatus are REMOVED. Classification thresholds
   now derive from Shift Master only:
     - required effective minutes = the canonical effective-hours contract
       (shift-service `calculateEffectiveHours`: effective = gross − break/60,
       hours rounded to 2dp; effective_hours is a DERIVED proto field, never
       persisted and never client-supplied — "server derives it").
     - when the shift carries no configured gross hours, or an inconsistent
       configuration makes the derivation unusable (break >= gross*60, i.e.
       effective <= 0), required minutes are null and classification falls
       back to the documented presence-based behavior (see
       computeAttendanceStatus) — the inconsistent configuration is reported,
       never silently overridden.
=========================== */

function requiredEffectiveMinutes(shift) {
  if (!shift) return null;
  const gross = Number(shift.grossHours);
  if (!Number.isFinite(gross) || gross <= 0) return null;
  const breakRaw = Number(shift.breakMinutes);
  const breakMin =
    Number.isFinite(breakRaw) && breakRaw > 0 ? breakRaw : 0;
  // Mirrors shift-service calculateEffectiveHours exactly (2dp hour parity).
  const effHours = Math.round((gross - breakMin / 60) * 100) / 100;
  const effMinutes = Math.round(effHours * 60);
  if (effMinutes <= 0) {
    // Inconsistent configuration (break consumes the whole gross window) —
    // shift-service blocks this at save time (assertBreakWithinGross), so it
    // can only come from legacy/broken rows. Report + treat as unresolvable.
    console.warn(
      `[attendance] inconsistent shift hours on shift ${shift.id} (grossHours=${shift.grossHours}, breakMinutes=${shift.breakMinutes}): effective hours would be <= 0; required-hours classification unavailable`
    );
    return null;
  }
  return effMinutes;
}

/* ===========================
   Shift lookup for the day
   Phase 4B-0: delegates to the canonical coverage resolver shared with the
   shift-assignment service (calendar-date inclusive rule, deterministic
   latest-validFrom winner, employee->organization boundary). The stored
   work-date instant (Attendance.date = server-local midnight) is converted
   to its LOCAL calendar key before resolution, so an IST row for 2026-10-12
   (stored 2026-10-11T18:30Z) resolves against business date 2026-10-12 —
   including assignments that START on that day (the previous instant-inclusive
   lte/gte rule missed first/last-day coverage and could pick an arbitrary row).
=========================== */

async function getShiftForDate(employeeId, organizationId, workDate) {
  try {
    const assignment = await resolveCoveringAssignment(prisma, {
      employeeId,
      organizationId,
      businessDate: workDateKey(workDate),
      includeShift: true,
    });

    return assignment?.shift || null;
  } catch (error) {
    console.log(
      `getShiftForDate(${employeeId}, ${workDate instanceof Date ? workDate.toISOString() : workDate})`,
      error
    );
    return null;
  }
}

/* ===========================
   Weekly Off lookup for the day
   Uses EmployeeWeeklyOffAssignment as sole source of truth.
   Shifts.weeklyOff is deprecated (never read here).
   Frequency-aware (ALL / FIRST / THIRD / LAST …) so alternate-Saturday style
   rules are honoured — see ./weeklyOff.js.
=========================== */

/* ===========================
   Restricted (optional) holiday yearly limit
   ---------------------------------------------------------------
   Each HolidayPolicy can cap how many restricted/optional holidays an
   employee may avail per calendar year (maxRestrictedPerYear). The cap is
   optional (null/0 = unlimited, backwards compatible). Availed restricted
   holidays are ordered chronologically; once the employee exceeds the cap,
   further un-worked restricted holidays are classified ABSENT (Loss of Pay).
   Working on a restricted holiday is a normal working day and does not
   consume a paid restricted-holiday slot for that day's classification.
=========================== */

async function getRestrictedHolidayContext(attendance) {
  try {
    const employeeId = attendance.employeeId;
    const organizationId = attendance.organizationId;
    if (!employeeId || !organizationId || !attendance.date) return null;

    const date = startOfDay(attendance.date);
    const dayKey = localDayKey(date);
    const year = date.getFullYear();

    // Holiday policy in effect for this employee on that date.
    const assignment = await prisma.employeeHolidayPolicyAssignment.findFirst({
      where: { employeeId, organizationId, effectiveFrom: { lte: endOfDay(date) } },
      orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
      include: { policy: { select: { id: true, maxRestrictedPerYear: true } } },
    });
    const policy = assignment?.policy;
    const max = Number(policy?.maxRestrictedPerYear) || 0;
    if (!policy || max <= 0) return null;

    // All holidays for this policy (plus unassigned/org-wide rows) in the year.
    const yearStart = new Date(year, 0, 1);
    const yearEnd = new Date(year + 1, 0, 1);
    const yearHolidays = await prisma.holidays.findMany({
      where: {
        organizationId,
        date: { gte: yearStart, lt: yearEnd },
        OR: [{ policyId: policy.id }, { policyId: null }],
      },
      orderBy: { date: "asc" },
    });

    const restricted = yearHolidays.filter(
      (h) =>
        h.leaveOptional === true ||
        String(h.type || "").toUpperCase() === "RESTRICTED" ||
        String(h.type || "").toUpperCase() === "OPTIONAL"
    );
    const current = restricted.find((h) => localDayKey(h.date) === dayKey);
    if (!current) return { isRestricted: false, overLimit: false };

    // Count restricted holidays before this date that were availed (no work).
    const prior = restricted.filter((h) => localDayKey(h.date) < dayKey);
    let availedBefore = 0;
    if (prior.length) {
      const records = await prisma.attendance.findMany({
        where: {
          employeeId,
          organizationId,
          date: { gte: startOfDay(prior[0].date), lte: endOfDay(prior[prior.length - 1].date) },
        },
        select: { date: true, checkIn: true, checkOut: true, status: true },
      });
      const workedKeys = new Set(
        records
          .filter(
            (r) =>
              r.checkIn ||
              r.checkOut ||
              String(r.status || "").toUpperCase() === "PRESENT"
          )
          .map((r) => localDayKey(r.date))
      );
      availedBefore = prior.filter((h) => !workedKeys.has(localDayKey(h.date))).length;
    }

    return { isRestricted: true, overLimit: availedBefore + 1 > max };
  } catch (e) {
    console.warn("[attendance] restricted holiday limit evaluation failed:", e?.message);
    return null;
  }
}

/* ===========================
   Compute attendance metrics
=========================== */

async function computeAttendanceStatus({ attendance, shift, weeklyOffDay, tz }) {
  try {
    const result = { ...attendance };
    const businessTz = tz || HOST_TZ;

    // Approved On-Duty is an authoritative day-kind: presence and hours were
    // written by the OD approval write-back, so punch-derived recomputation
    // must not downgrade it to ABSENT/PENDING.
    if (String(attendance.mode || '').toUpperCase() === 'ON_DUTY') {
      return {
        ...attendance,
        status: 'PRESENT',
        grossHours: attendance.grossHours ?? 0,
        effectiveHours: attendance.effectiveHours ?? 0,
        lateArrivalMinutes: 0,
      };
    }

    const checkIn = attendance.checkIn ? new Date(attendance.checkIn) : null;
    const checkOut = attendance.checkOut ? new Date(attendance.checkOut) : null;

    const attendanceLogs = await prisma.attendanceLogs.findMany({
      where: { deletedAt: null,
        attendanceId: attendance.id,
      },
      orderBy: { createdAt: "asc" },
    })

    let grossMinutes = 0;
    let effectiveMinutes = 0;
    let openCheckInTime = null;
    let firstRealPunchAt = null;
    let lastRealPunchAt = null;

    for (const log of attendanceLogs) {
      // SYSTEM_AUTO_CLOSE is a rule-derived closure: keep it for gross span
      // but do not count it as employee-worked effective time.
      const isAutoClose = log.source === "SYSTEM_AUTO_CLOSE";
      const at = log.createdAt ? new Date(log.createdAt) : null;
      if (at && !isNaN(at.getTime()) && !isAutoClose) {
        if (!firstRealPunchAt || at < firstRealPunchAt) firstRealPunchAt = at;
        if (!lastRealPunchAt || at > lastRealPunchAt) lastRealPunchAt = at;
      }

      if (log.type === 'CHECK_IN') {
        if (!isAutoClose) openCheckInTime = at;
      } else if (log.type === 'CHECK_OUT' && openCheckInTime) {
        const outAt = at || openCheckInTime;
        if (!isAutoClose) {
          effectiveMinutes += Math.max(0, (outAt - openCheckInTime) / 60000);
        }
        openCheckInTime = null;
      }
    }

    const hasOpenSession = !!openCheckInTime;
    // Past-day open sessions must NOT run to "now" (creates 24h+ bogus totals).
    // Cap at shift end when known; otherwise treat as missing punch (no hours).
    const attendanceDayKey = localDayKey(attendance.date, businessTz);
    const todayKey = localDayKey(new Date(), businessTz);
    const isPastAttendanceDay = !!attendanceDayKey && !!todayKey && attendanceDayKey < todayKey;
    let missingPunchOut = false;
    if (firstRealPunchAt) {
      let grossEnd;
      if (hasOpenSession) {
        if (isPastAttendanceDay) {
          // try shift end cap
          let cap = null;
          if (shift && shift.endTime) {
            const endStr = String(shift.endTime);
            const hm = endStr.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
            if (hm) {
              const base = new Date(attendance.date);
              // build end in business tz by using UTC components of stored day then set time; fallback to local
              cap = new Date(base);
              cap.setUTCHours(Number(hm[1]), Number(hm[2]), Number(hm[3] || 0), 0, 0);
              // if end <= start assume overnight
              const startMin = shiftMinutesOfDay(shift.startTime);
              const endMin = shiftMinutesOfDay(shift.endTime);
              if (startMin !== null && endMin !== null && endMin <= startMin) cap = new Date(cap.getTime() + 24 * 60 * 60000);
            } else {
              const t = new Date(endStr); if (!isNaN(t.getTime())) cap = t;
            }
          }
          if (cap && !isNaN(cap.getTime()) && cap > firstRealPunchAt) {
            grossEnd = cap;
            effectiveMinutes += Math.max(0, (grossEnd - openCheckInTime) / 60000);
          } else {
            // no safe cap -> missing punch; do not fabricate hours
            grossEnd = null;
            missingPunchOut = true;
          }
        } else {
          grossEnd = new Date();
          effectiveMinutes += Math.max(0, (Date.now() - openCheckInTime.getTime()) / 60000);
        }
      } else {
        grossEnd = (checkOut ? new Date(checkOut) : lastRealPunchAt || new Date());
      }
      if (grossEnd) {
        grossMinutes = Math.max(0, (grossEnd - firstRealPunchAt) / 60000);
      } else {
        grossMinutes = 0;
        // keep effectiveMinutes as 0 when missing punch-out on past day
        if (missingPunchOut) effectiveMinutes = 0;
      }
    } else if (checkIn) {
      if (checkOut) {
        grossMinutes = Math.max(0, (new Date(checkOut).getTime() - new Date(checkIn).getTime()) / 60000);
      } else if (isPastAttendanceDay) {
        grossMinutes = 0; missingPunchOut = true;
      } else {
        grossMinutes = Math.max(0, (Date.now() - new Date(checkIn).getTime()) / 60000);
      }
    }

    // Gross must always cover effective (breaks are inside gross span).
    if (effectiveMinutes > grossMinutes) grossMinutes = effectiveMinutes;
    // =====================================================================
    // Phase 2 — Late-arrival METRIC is independent of any grace/penalty rule:
    // it records the raw minutes past the scheduled shift start. Semantics:
    //   - FIXED shifts only: a FLEXIBLE shift has no configured reference
    //     start time (its stored range is a placeholder), so no fixed-start
    //     lateness is ever derived for it.
    //   - Shift start is read via the canonical UTC accessors
    //     (Shifts.startTime is 1970-01-01 UTC-encoded; local getHours() was
    //     the historical +05:30 lateness skew) and compared as a wall-clock
    //     time-of-day in the resolved attendance timezone.
    // Phase 2.1: the legacy AttendancePolicies.graceMinutes is GONE — TTP
    // currently carries no allowed-lateness/grace field (reported
    // configuration gap; capture_config is the proposed home). Classification
    // below uses the raw metric only (lateMinutes > 0), never a grace value.
    // =====================================================================
    let lateMinutes = 0;

    // Use first real punch (from logs) for arrival; record.checkIn can point to
    // a later session after multiple check-ins and would overstate lateness.
    const arrivalTime = firstRealPunchAt || checkIn;
    if (shift && arrivalTime) {
      const shiftType = String(shift.shiftType || "FIXED").toUpperCase();
      const shiftStartMin = shiftMinutesOfDay(shift.startTime);
      if (shiftType === "FIXED" && shiftStartMin !== null) {
        const diff = zonedMinutesOfDay(arrivalTime, businessTz) - shiftStartMin;
        if (diff > 0) {
          lateMinutes = diff; // raw metric, recorded independently
        }
      }
    }

    let status = attendance.status || "PENDING";

    // Restricted (optional) holiday: the employee may choose to avail it OR
    // work normally. If they punched in/out, classification must run as a
    // regular working day (PRESENT/LATE/...) instead of forcing HOLIDAY.
    // Not working keeps HOLIDAY up to the policy's yearly restricted limit;
    // beyond the limit the day is LOP (ABSENT). Public/non-restricted
    // holidays are unaffected (isRestricted=false).
    const hasRealWork = Boolean(firstRealPunchAt || checkIn || checkOut);
    const restrictedHoliday = attendance.isHoliday
      ? await getRestrictedHolidayContext(attendance)
      : null;
    const restrictedHolidayWorked =
      Boolean(restrictedHoliday?.isRestricted) && hasRealWork;

    if (status === "REGULARISED") {
      // Regularised days keep their status — do not recompute from punch
      // times. They are also exempt from lateness/penalty, so the raw late
      // metric is zeroed even though the punches still exist.
      lateMinutes = 0;
    } else if (attendance.isHoliday && restrictedHoliday?.isRestricted && !restrictedHolidayWorked) {
      // Restricted/optional holiday, not worked: paid until the yearly cap,
      // then Loss of Pay for the excess.
      status = restrictedHoliday.overLimit ? "ABSENT" : "HOLIDAY";
    } else if (attendance.isHoliday && !restrictedHolidayWorked) {
      status = "HOLIDAY";
    } else if (weeklyOffDay && !restrictedHolidayWorked) {
      status = weeklyOffDay.type === 'FIRST_HALF' || weeklyOffDay.type === 'SECOND_HALF' ? "HALF_DAY" : "WEEKLY_OFF";
    } else if (!checkIn && !checkOut) {
      const leaveDate = new Date(attendance.date);
      const dayStart = new Date(leaveDate.getFullYear(), leaveDate.getMonth(), leaveDate.getDate());
      const dayEnd = new Date(dayStart);
      dayEnd.setDate(dayEnd.getDate() + 1);
      const approvedLeave = await prisma.leaveRequests.findFirst({
        where: { deletedAt: null,
          employeeId: attendance.employeeId,
          startDate: { lt: dayEnd },
          endDate: { gte: dayStart },
          status: "APPROVED",
        },
      });
      if (approvedLeave) {
        status = "LEAVE";
      } else {
        status = "PENDING";
      }
    } else {
      // ===================================================================
      // Phase 2.1 — documented no-legacy classification. TTP has NO
      // classification thresholds today (capture_config is an empty schema;
      // partialDay* are per-request LIMITS and are deliberately never
      // reinterpreted as day-classification thresholds). The legacy
      // AttendancePolicies full/half/grace thresholds are removed; the only
      // authoritative hour requirement left in-schema is Shift Master:
      //   required minutes = derived shift effective hours (gross − break,
      //   the canonical calculateEffectiveHours contract).
      // Mapping (raw late stays independent of the metric):
      //   effective >= required          -> PRESENT
      //   effective >= required / 2      -> HALF_DAY
      //   any raw lateness (late > 0)    -> LATE   (no grace configured)
      //   otherwise                      -> ABSENT
      // When required minutes are UNRESOLVABLE (no shift assignment, or the
      // shift carries no gross hours / an inconsistent gross-vs-break
      // configuration — reported above), day completion cannot be judged:
      //   effective > 0 (real measured work) -> PRESENT
      //   late > 0                           -> LATE
      //   otherwise                          -> ABSENT
      // This is an explicitly documented interim behavior; the proposed TTP
      // addition (capture_config classification settings: grace, half/full
      // day thresholds) is reported, not invented here.
      // ===================================================================
      const requiredMinutes = requiredEffectiveMinutes(shift);
      if (requiredMinutes !== null) {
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

    result.grossHours = grossMinutes / 60;
    result.effectiveHours = effectiveMinutes / 60;
    result.lateArrivalMinutes = lateMinutes;
    result.status = status;

    return result;
  } catch (error) {
    console.log(
      `computeAttendanceStatus({ ${JSON.stringify(attendance)}, ${JSON.stringify(
        shift
      )} })`,
      error
    );
  }
}

const IST_TZ = process.env.ATTENDANCE_BUSINESS_TIMEZONE || 'Asia/Kolkata';

function formatDateTime(date) {
  if (!date) return '';
  return new Date(date).toLocaleString('en-IN', {
    timeZone: IST_TZ,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}
function formatDate(date) {
  if (!date) return '';
  return new Date(date).toLocaleString('en-IN', {
    timeZone: IST_TZ,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

/* ===========================
   Mapper to gRPC AttendanceObject
=========================== */

function mapAttendanceToProto(att) {
  const gross = Number(att.grossHours ?? 0) || 0;
  const effective = Number(att.effectiveHours ?? 0) || 0;
  const breakMinutes = att.breakMinutes ?? Math.max(0, Math.round((gross - effective) * 60));
  return {
    id: att.id,
    organization_id: att.organizationId,
    employee_id: att.employeeId,
    date: att.date ? formatDate(att.date) : "",
    check_in: att.checkIn ? formatDateTime(att.checkIn) : "",
    check_out: att.checkOut ? formatDateTime(att.checkOut) : "",
    gross_hours: gross,
    effective_hours: effective,
    break_minutes: breakMinutes,
    late_arrival_minutes: att.lateArrivalMinutes ?? 0,
    status: att.status ?? "PENDING",
    mode: att.mode ?? "OFFICE",
    is_penalized: !!att.isPenalized,
    penalty_days: att.penaltyDays ?? 0,
    penalty_reason: att.penaltyReason || "",
    penalty_type: att.penaltyType || "",
    logs: att.logs && att.logs.map(e => ({
      ...e,
      createdAt: e.createdAt ? formatDateTime(e.createdAt) : '',
      updatedAt: e.updatedAt ? formatDateTime(e.updatedAt) : '',
      deletedAt: e.deletedAt ? formatDateTime(e.deletedAt) : '',
    })),
    employee: att.employee && (() => {
      const dept = att.employee.departmentAssignments?.[0]?.department;
      const deptName = dept?.parent?.name || dept?.name || '';
      const subDeptName = dept?.parent?.name ? (dept?.name || '') : '';
      return {
        id: att.employee.id,
        first_name: att.employee.firstName,
        last_name: att.employee.lastName,
        email: att.employee.email,
        phone: att.employee.phone,
        department_name: deptName,
        sub_department_name: subDeptName,
      };
    })(),
    organization: att.employee && {
      id: att.organization.id,
      name: att.organization.name,
      domain: att.organization.domain,
      email: att.organization.email,
      contactPersonName: att.organization.contactPersonName,
      contactPersonNumber: att.organization.contactPersonNumber,
      industry: att.organization.industry,
    }
  };
}

/** Raw punch metadata stored on biometric log rows for audit. Only the
 *  biometric channel carries this; web punches keep their existing log shape. */
function biometricLogMetadata({ source, device_id, device_name, punch_time }) {
  if (!isBiometricSource(source)) return undefined;
  return {
    source: BIOMETRIC_SOURCE,
    deviceId: device_id || null,
    deviceName: device_name || null,
    devicePunchAt: punch_time || null,
  };
}

/* ===========================
   gRPC Implementation
=========================== */

const impl = {
  // ----------------------
  // CheckIn
  // ----------------------
  CheckIn: async (call, callback) => {
    try {
      const {
        employee_id,
        ip_address,
        latitude,
        longitude,
        source,
        device_id,
        device_name,
        punch_time,
      } = call.request;

      if (!employee_id || employee_id.length !== 24) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Invalid employee_id",
        });
      }

      const employee = await prisma.organizationEmployees.findFirst({
        where: { deletedAt: null, id: employee_id },
      });

      if (!employee || employee.deletedAt) {
        return callback({
          code: grpc.status.NOT_FOUND,
          message: "Employee not found",
        });
      }

      const biometric = isBiometricSource(source);
      // proto-loader emits 0 for omitted numeric fields — never persist a
      // fake {0,0} geo location for punch sources that carry no coordinates.
      const hasGeo =
        latitude !== null && longitude !== null && (latitude !== 0 || longitude !== 0);
      // Device punches carry their own recorded timestamp; web punches use the
      // server clock.
      const punchAt = biometric
        ? resolveDevicePunchAt(punch_time)
        : new Date();

      // TTP is the SOLE authority for punch eligibility. The WEB gate keeps its
      // original ordering (deny before timezone/business-date resolution);
      // biometric additionally needs the punch's business date to resolve the
      // policy that was effective on the day the device recorded the punch.
      if (!biometric) {
        await enforceWebPunchPolicy({ employee, ipAddress: ip_address });
      }

      // Phase 2 — business date = punch calendar date in the resolved
      // attendance timezone (employee location → org location → env → host).
      // Row storage keeps the server-local-midnight calendar-key convention.
      const tz = await resolveAttendanceTimezone(employee);
      const punchKey = zonedKey(punchAt, tz);
      const today = businessDateInstant(punchKey);

      if (biometric) {
        await enforceBiometricPunchPolicy({ employee, businessDate: today });
      }

      // Auto-close stale open sessions from previous business days so only
      // one open session exists per employee. Close at last real activity or
      // shift end; never fabricate employee work time.
      const staleOpen = await prisma.attendance.findMany({
        where: {
          deletedAt: null,
          employeeId: employee_id,
          checkIn: { not: null },
          checkOut: null,
          date: { lt: today },
        },
        include: { logs: { where: { deletedAt: null }, orderBy: { createdAt: 'asc' } } },
      });
      for (const stale of staleOpen) {
        const lastRealLog = [...(stale.logs || [])].reverse().find((l) => l.source !== 'SYSTEM_AUTO_CLOSE' && l.createdAt);
        let closeAt = lastRealLog?.createdAt ? new Date(lastRealLog.createdAt) : null;
        if (!closeAt) {
          try {
            const staleShift = await getShiftForDate(employee_id, employee.organizationId, stale.date);
            const endMin = shiftMinutesOfDay(staleShift?.endTime);
            if (staleShift && endMin !== null) {
              const key = zonedKey(stale.date, tz);
              const startMin = shiftMinutesOfDay(staleShift.startTime) ?? 0;
              let end = endMin;
              if (end <= startMin) end += 24 * 60; // overnight
              const base = businessDateInstant(key);
              closeAt = new Date(base.getTime() + end * 60000);
            }
          } catch {}
        }
        if (!closeAt) closeAt = new Date(stale.checkIn);
        if (closeAt < new Date(stale.checkIn)) closeAt = new Date(stale.checkIn);

        const closedStale = await prisma.attendance.updateMany({
          where: { id: stale.id, checkOut: null, deletedAt: null },
          data: { checkOut: closeAt, autoClosed: true, missingClockOut: true },
        });
        if (closedStale.count > 0) {
          await prisma.attendanceLogs.create({
            data: {
              deletedAt: null,
              attendanceId: stale.id,
              type: 'CHECK_OUT',
              ipAddress: null,
              geoLocation: null,
              source: 'SYSTEM_AUTO_CLOSE',
              createdAt: closeAt,
            },
          });
          try {
            const staleShift = await getShiftForDate(employee_id, employee.organizationId, stale.date);
            const staleWeeklyOff = await getWeeklyOffForDate(prisma, employee_id, stale.date);
            const staleComputed = await computeAttendanceStatus({ attendance: { ...stale, checkOut: closeAt }, shift: staleShift, weeklyOffDay: staleWeeklyOff, tz });
            if (staleComputed) {
              await prisma.attendance.update({
                where: { id: stale.id },
                data: {
                  grossHours: staleComputed.grossHours,
                  effectiveHours: staleComputed.effectiveHours,
                  lateArrivalMinutes: staleComputed.lateArrivalMinutes,
                  status: staleComputed.status,
                },
              });
            }
          } catch (e) {
            console.warn('[CheckIn] stale session recompute failed', stale.id, e?.message);
          }
        }
      }

      // find or create attendance for the punch's business date
      let attendance = await prisma.attendance.findFirst({
        where: { deletedAt: null,
          employeeId: employee_id,
          date: today,
        },
      });

      // Phase 2 — duplicate check-in detection: an OPEN session (checkIn set,
      // checkOut null) on this business date means the employee is already
      // clocked in. A repeated request (retry / double-tap) must NOT open a
      // second session nor pollute the punch history — it is an idempotent
      // no-op. An open session from the PREVIOUS business date (employee
      // forgot to check out) never blocks today's punch; it is left for the
      // missing-punch sweeper to close with a distinguishable system event.
      if (attendance && attendance.checkIn && !attendance.checkOut) {
        return callback(null, {
          attendance: mapAttendanceToProto(attendance),
          success: true,
          message: "Already checked in",
        });
      }

      if (!attendance) {
        attendance = await prisma.attendance.create({
          data: {
            organizationId: employee.organizationId,
            employeeId: employee_id,
            date: today,
            checkIn: punchAt,
            checkOut: null,
            location:
              hasGeo
                ? { latitude, longitude }
                : null,
            deletedAt: null
          },
        });
      } else {
        // Business-date row exists. Either it is an empty legacy row
        // (checkIn null) or it holds a COMPLETED earlier session — reopen it
        // for a new session (checkOut back to null while the new session
        // runs). The earlier CHECK_IN/CHECK_OUT log pair keeps the first
        // session's raw punch history intact; raw events are never rewritten.
        if (!attendance.checkIn) {
          attendance = await prisma.attendance.update({
            where: { id: attendance.id },
            data: {
              checkIn: punchAt,
              location:
                hasGeo
                  ? { latitude, longitude }
                  : attendance.location,
            },
          });
        } else {
          attendance = await prisma.attendance.update({
            where: { id: attendance.id },
            data: {
              // A new session starts NOW — reusing the previous session's
              // checkIn would compute late/effective hours from stale punches.
              checkIn: punchAt,
              checkOut: null,
              location:
                hasGeo
                  ? { latitude, longitude }
                  : attendance.location,
            },
          })
        }
      }

      // log check-in
      await prisma.attendanceLogs.create({
        data: { deletedAt: null,
          attendanceId: attendance.id,
          type: "CHECK_IN",
          ipAddress: ip_address || null,
          geoLocation:
            hasGeo
              ? { latitude, longitude }
              : null,
          source: biometric ? BIOMETRIC_SOURCE : source ?? "UNKNOWN",
          metadata: biometricLogMetadata({
            source,
            device_id,
            device_name,
            punch_time,
          }),
        },
      });

      const shift = await getShiftForDate(employee_id, employee.organizationId, today);
      const weeklyOffDay = await getWeeklyOffForDate(prisma, employee_id, attendance.date);

      // recompute metrics
      // Phase 4B-0: computeAttendanceStatus is async (reads attendance logs and
      // approved leaves) — its result MUST be awaited before the dependent
      // persistence below. Without the await all four fields were `undefined`
      // (Prisma skips undefined), so punches never persisted any computed
      // metric or status; only RecomputeAttendance did. If the computation
      // itself fails it already logs and returns undefined — the punch above
      // has been written, so the metric update is skipped and the punched row
      // is returned unchanged instead of failing the punch with an INTERNAL.
      const computed = await computeAttendanceStatus({
        attendance,
        shift,
        weeklyOffDay,
        tz,
      });

      // Phase 2 — persist metrics. grossHours is persisted ONLY for CLOSED
      // sessions: while a session is open its elapsed value is a moving
      // target (Date.now()), and re-persisting it on every punch/read made
      // the stored value grow without bound. Open sessions still RETURN the
      // computed in-memory elapsed below for display; the stored row stays
      // stable until the session is closed by a checkout or the sweeper.
      const updated = computed
        ? await prisma.attendance.update({
            where: { id: attendance.id },
            data: {
              ...(attendance.checkOut ? { grossHours: computed.grossHours } : {}),
              effectiveHours: computed.effectiveHours,
              lateArrivalMinutes: computed.lateArrivalMinutes,
              status: computed.status,
            },
          })
        : attendance;

      // Response carries fresh computed values (including open-session
      // elapsed gross for display) without persisting them.
      const responseData =
        computed && !updated.checkOut
          ? { ...updated, grossHours: computed.grossHours }
          : updated;

      return callback(null, {
        attendance: mapAttendanceToProto(responseData),
        success: true,
        message: "Successfully checked-in",
      });
    } catch (e) {
      console.error("[CheckIn Error]", e);
      if (e.code && e.message) return callback(e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },

  // ----------------------
  // CheckOut
  // ----------------------
  CheckOut: async (call, callback) => {
    try {
      const {
        employee_id,
        ip_address,
        latitude,
        longitude,
        source,
        device_id,
        device_name,
        punch_time,
      } = call.request;

      if (!employee_id || employee_id.length !== 24) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Invalid employee_id",
        });
      }

      const employee = await prisma.organizationEmployees.findUnique({
        where: { id: employee_id },
      });

      if (!employee || employee.deletedAt) {
        return callback({
          code: grpc.status.NOT_FOUND,
          message: "Employee not found",
        });
      }

      const biometric = isBiometricSource(source);
      // proto-loader emits 0 for omitted numeric fields — never persist a
      // fake {0,0} geo location for punch sources that carry no coordinates.
      const hasGeo =
        latitude !== null && longitude !== null && (latitude !== 0 || longitude !== 0);
      const punchAt = biometric
        ? resolveDevicePunchAt(punch_time)
        : new Date();

      // Clock-out enforces the SAME effective TTP as clock-in (WEB gate keeps
      // its original ordering).
      if (!biometric) {
        await enforceWebPunchPolicy({ employee, ipAddress: ip_address });
      }

      // Phase 2 — same resolved business-date/timezone convention as CheckIn.
      const tz = await resolveAttendanceTimezone(employee);
      const punchKey = zonedKey(punchAt, tz);

      if (biometric) {
        await enforceBiometricPunchPolicy({
          employee,
          businessDate: businessDateInstant(punchKey),
        });
      }

      // Phase 2 — attach the checkout to the employee's valid OPEN session:
      // the most recent row with checkIn set and checkOut null on this
      // business date OR the previous one (post-midnight checkout attaches to
      // yesterday's session instead of creating a duplicate new-day row).
      // A checkout never CREATES a row anymore — the old "checkout without
      // check-in" path produced orphan single-punch attendance records.
      const openSessions = await prisma.attendance.findMany({
        where: {
          deletedAt: null,
          employeeId: employee_id,
          checkIn: { not: null },
          checkOut: null,
          date: {
            in: [
              businessDateInstant(punchKey),
              previousBusinessDateInstant(punchKey),
            ],
          },
        },
        orderBy: { date: "desc" },
        take: 1,
      });
      let attendance = openSessions[0] || null;

      // A device cannot close a session before it was opened (bad device clock).
      if (
        biometric &&
        attendance &&
        punchAt.getTime() < new Date(attendance.checkIn).getTime()
      ) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Device punch_time cannot be earlier than the check-in time",
        });
      }

      if (!attendance) {
        // No open session. If this business date's row is already closed,
        // the request is a duplicate checkout → idempotent no-op (no new
        // log; the stored checkOut is never overwritten or re-closed).
        const todayRow = await prisma.attendance.findFirst({
          where: {
            deletedAt: null,
            employeeId: employee_id,
            date: businessDateInstant(punchKey),
          },
        });
        if (todayRow && todayRow.checkIn && todayRow.checkOut) {
          return callback(null, {
            attendance: mapAttendanceToProto(todayRow),
            success: true,
            message: "Already checked out",
          });
        }
        // Overnight retry: a PREVIOUS-business-date session that was closed
        // earlier during the current business day (its checkOut falls on
        // today's key) — same idempotent no-op semantics.
        const prevRow = await prisma.attendance.findFirst({
          where: {
            deletedAt: null,
            employeeId: employee_id,
            date: previousBusinessDateInstant(punchKey),
          },
        });
        if (
          prevRow &&
          prevRow.checkIn &&
          prevRow.checkOut &&
          zonedKey(prevRow.checkOut, tz) === punchKey
        ) {
          return callback(null, {
            attendance: mapAttendanceToProto(prevRow),
            success: true,
            message: "Already checked out",
          });
        }
        // Nothing to close at all (never checked in, or the open session is
        // stale/outside the permitted window below).
        return callback({
          code: grpc.status.NOT_FOUND,
          message: "No open attendance session to check out of",
        });
      }

      // Permitted session duration: when the session's resolved shift carries
      // maxShiftDurationHours it bounds how old an open session may be and
      // still accept a checkout. An expired session is stale — it belongs to
      // the missing-punch sweeper (system close) or a regularisation
      // correction — and must never be attached to an unrelated late
      // checkout. Without configured max, the today/previous-business-date
      // window above is the permitted duration.
      const sessionShift = await getShiftForDate(
        employee_id,
        attendance.organizationId,
        attendance.date
      );
      const maxSessionHours = Number(sessionShift?.maxShiftDurationHours) || null;
      if (
        maxSessionHours &&
        punchAt.getTime() - new Date(attendance.checkIn).getTime() >
          maxSessionHours * 3600e3
      ) {
        return callback({
          code: grpc.status.NOT_FOUND,
          message: `Open session expired (exceeds the configured ${maxSessionHours}-hour maximum session duration)`,
        });
      }

      // Double-close guard: only a row that is still open may be closed (a
      // concurrent request may have closed it between lookup and update).
      const closed = await prisma.attendance.updateMany({
        where: { id: attendance.id, checkOut: null, deletedAt: null },
        data: {
          checkOut: punchAt,
          location:
            hasGeo
              ? { latitude, longitude }
              : undefined,
        },
      });
      if (closed.count === 0) {
        const current = await prisma.attendance.findFirst({
          where: { id: attendance.id, deletedAt: null },
        });
        return callback(null, {
          attendance: mapAttendanceToProto(current),
          success: true,
          message: "Already checked out",
        });
      }
      attendance = { ...attendance, checkOut: punchAt };

      await prisma.attendanceLogs.create({
        data: { deletedAt: null,
          attendanceId: attendance.id,
          type: "CHECK_OUT",
          ipAddress: ip_address || null,
          geoLocation:
            hasGeo
              ? { latitude, longitude }
              : null,
          source: biometric ? BIOMETRIC_SOURCE : source ?? "UNKNOWN",
          metadata: biometricLogMetadata({
            source,
            device_id,
            device_name,
            punch_time,
          }),
        },
      });

      // Resolve against the SESSION's business date (attendance.date), so a
      // post-midnight checkout computes the shift/weekly-off of the day the
      // session belongs to — not the day the checkout happened.
      const shift = await getShiftForDate(employee_id, employee.organizationId, attendance.date);
      const weeklyOffDay = await getWeeklyOffForDate(prisma, employee_id, attendance.date);

      // Phase 4B-0: await the async computation before persisting (same fix as
      // CheckIn — see the detailed comment there). The punch (attendance row +
      // CHECK_OUT log) is already written above; a failed computation skips
      // only the metric update and returns the punched row unchanged.
      const computed = await computeAttendanceStatus({
        attendance,
        shift,
        weeklyOffDay,
        tz,
      });

      // Session is now closed → gross hours are final and safe to persist.
      const updated = computed
        ? await prisma.attendance.update({
            where: { id: attendance.id },
            data: {
              grossHours: computed.grossHours,
              effectiveHours: computed.effectiveHours,
              lateArrivalMinutes: computed.lateArrivalMinutes,
              status: computed.status,
            },
          })
        : attendance;

      return callback(null, {
        attendance: mapAttendanceToProto(updated),
        success: true,
        message: "Successfully checked out",
      });
    } catch (e) {
      console.error("[CheckOut Error]", e);
      if (e.code && e.message) return callback(e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },

  // ----------------------
  // CreateAttendance (Manual)
  // ----------------------
  CreateAttendance: async (call, callback) => {
    try {
      const data = call.request;

      const {
        organization_id,
        employee_id,
        date,
        check_in,
        check_out,
        location,
        gross_hours,
        effective_hours,
        late_arrival_minutes,
        status,
        is_holiday,
        notes,
        mode,
      } = data;

      if (!organization_id || organization_id.length !== 24) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Invalid organization_id",
        });
      }

      if (!employee_id || employee_id.length !== 24) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Invalid employee_id",
        });
      }

      if (!date) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "date is required",
        });
      }

      const employee = await prisma.organizationEmployees.findUnique({
        where: { id: employee_id },
      });

      if (!employee || employee.deletedAt) {
        return callback({
          code: grpc.status.NOT_FOUND,
          message: "Employee not found",
        });
      }

      // Phase 4A′.1 — organization isolation AT THE WRITE. The gateway proves
      // the target employee is inside the admin's trusted organization before
      // forwarding; the same invariant is re-checked here so a forged
      // organization_id on a direct/internal call can neither point the write
      // at another organization nor stamp a row whose organizationId
      // contradicts the employee's own record. The row below is always
      // stamped with the employee's own organizationId (same derivation rule
      // CheckIn already applies), so lookup and write are both unscoped-
      // bypass-proof.
      if (
        String(organization_id).trim().toLowerCase() !==
        String(employee.organizationId).trim().toLowerCase()
      ) {
        return callback({
          code: grpc.status.PERMISSION_DENIED,
          message: "Employee does not belong to the organization",
        });
      }

      const attendanceDate = startOfDay(parseDate(date));
      if (!attendanceDate) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Invalid date format",
        });
      }

      const existingAttendance = await prisma.attendance.findFirst({
        where: { deletedAt: null,
          employeeId: employee_id,
          date: attendanceDate,
        },
      });

      if (existingAttendance) {
        return callback({
          code: grpc.status.ALREADY_EXISTS,
          message: "Attendance already exists for this date",
        });
      }

      const attendance = await prisma.attendance.create({
        data: {
          // Phase 4A′.1: derived from the trusted employee record above —
          // the request body can no longer influence which organization the
          // row is written under (mismatched org is rejected before this).
          organizationId: employee.organizationId,
          employeeId: employee_id,
          date: attendanceDate,
          checkIn: parseDate(check_in),
          checkOut: parseDate(check_out),
          location: location
            ? { latitude: location.latitude, longitude: location.longitude }
            : null,
          grossHours: gross_hours ?? null,
          effectiveHours: effective_hours ?? null,
          lateArrivalMinutes: late_arrival_minutes ?? null,
          status: status ?? "PENDING",
          isHoliday: is_holiday ?? false,
          notes: notes ?? null,
          mode: mode || "OFFICE",
          deletedAt: null,
        },
      });

      return callback(null, {
        attendance: mapAttendanceToProto(attendance),
        success: true,
        message: "Attendance created successfully",
      });
    } catch (e) {
      console.error("[CreateAttendance Error]", e);
      if (e.code && e.message) return callback(e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },

  // ----------------------
  // RecomputeAttendance
  // ----------------------
  RecomputeAttendance: async (call, callback) => {
    try {
      const { employee_id, date } = call.request;

      if (!employee_id || employee_id.length !== 24) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Invalid employee_id",
        });
      }

      const d = date ? startOfDay(parseDate(date)) : startOfDay(new Date());
      if (!d) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Invalid date",
        });
      }

      const employee = await prisma.organizationEmployees.findUnique({
        where: { id: employee_id },
      });

      if (!employee || employee.deletedAt) {
        return callback({
          code: grpc.status.NOT_FOUND,
          message: "Employee not found",
        });
      }

      let attendance = await prisma.attendance.findFirst({
        where: { deletedAt: null,
          employeeId: employee_id,
          date: d,
        },
      });

      if (!attendance) {
        return callback({
          code: grpc.status.NOT_FOUND,
          message: "Attendance not found for given date",
        });
      }

      const shift = await getShiftForDate(employee_id, employee.organizationId, d);
      const weeklyOffDay = await getWeeklyOffForDate(prisma, employee_id, d);
      const tz = await resolveAttendanceTimezone(employee);

      const computed = await computeAttendanceStatus({
        attendance,
        shift,
        weeklyOffDay,
        tz,
      });

      // Phase 2 — this endpoint is the portal's RECOMPUTE-ON-READ path: it
      // runs on every read of today's attendance. While a session is still
      // open, its gross hours are a moving target (Date.now() − checkIn);
      // persisting them here made the stored value grow without bound on
      // repeated reads. For open sessions only the stable fields (effective,
      // late, status) are persisted — the stored row stays fixed until the
      // session is closed by a checkout or the missing-punch sweeper. The
      // RESPONSE below still carries the fresh computed elapsed for display.
      const updated = computed
        ? await prisma.attendance.update({
            where: { id: attendance.id },
            data: {
              ...(attendance.checkOut ? { grossHours: computed.grossHours } : {}),
              effectiveHours: computed.effectiveHours,
              lateArrivalMinutes: computed.lateArrivalMinutes,
              status: computed.status,
            },
          })
        : attendance;

      const responseData =
        computed && !updated.checkOut
          ? { ...updated, grossHours: computed.grossHours }
          : updated;

      return callback(null, {
        attendance: mapAttendanceToProto(responseData),
        success: true,
        message: "Attendance re-computed successfully",
      });
    } catch (e) {
      console.error("[RecomputeAttendance Error]", e);
      if (e.code && e.message) return callback(e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },

  // ----------------------
  // ListAttendance (month)
  // ----------------------
  ListAttendance: async (call, callback) => {
    try {
      const { employee_id, month } = call.request;

      if (!employee_id || employee_id.length !== 24) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Invalid employee_id",
        });
      }

      if (!month || !/^\d{4}-\d{2}$/.test(month)) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "month must be YYYY-MM",
        });
      }

      const [yearStr, monthStr] = month.split("-");
      const year = Number(yearStr);
      const m = Number(monthStr) - 1;
      const from = new Date(year, m, 1);
      const to = new Date(year, m + 1, 1);

      const records = await prisma.attendance.findMany({
        where: { deletedAt: null,
          employeeId: employee_id,
          date: { gte: from, lt: to },
        },
        include: {
          logs: true,
          employee: true,
          organization: true,
        },
        orderBy: { date: "desc" },
      });

      // Latest regularisation per attendance row (mirrors the org-wide view).
      // The employee log uses this to render a "Reg" badge and to suppress
      // penalty/late indicators while a request is pending or approved.
      const regByAtt = new Map();
      if (records.length) {
        const regs = await prisma.attendanceRegularisation.findMany({
          where: {
            deletedAt: null,
            attendanceId: { in: records.map((r) => r.id) },
          },
          orderBy: { createdAt: "desc" },
        });
        const rank = { PENDING: 3, APPROVED: 2, REJECTED: 1, CANCELLED: 1 };
        for (const r of regs) {
          const prev = regByAtt.get(r.attendanceId);
          const rRank = rank[r.status] || 0;
          const pRank = prev ? rank[prev.status] || 0 : -1;
          if (!prev || rRank > pRank) regByAtt.set(r.attendanceId, r);
        }
      }

      // Recompute status for each record to reflect latest leave/holiday/weekly-off state
      // Phase 2: same resolved business-date timezone as the punch path
      // (single employee per request). This is a READ path — it never
      // persists computed values, so open-session metrics cannot grow here.
      const recomputed = [];
      const listTz = records.length
        ? await resolveAttendanceTimezone(records[0].employee)
        : HOST_TZ;
      for (const rec of records) {
        try {
          const d = new Date(rec.date);
          const shift = await getShiftForDate(employee_id, rec.organizationId, d);
          const weeklyOffDay = await getWeeklyOffForDate(prisma, employee_id, d);
          const computed = await computeAttendanceStatus({ attendance: rec, shift, weeklyOffDay, tz: listTz });
          // Merge computed metrics (status, gross/effective, lateness) — not
          // just status — so regularised days drop their stored late metric.
          recomputed.push(computed ? { ...rec, ...computed } : rec);
        } catch {
          recomputed.push(rec);
        }
      }

      return callback(null, {
        attendance: recomputed.map((rec) => {
          const mapped = mapAttendanceToProto(rec);
          const reg = regByAtt.get(rec.id);
          if (reg) {
            mapped.regularisation_status = reg.status;
            mapped.regularisation_id = reg.id;
            mapped.regularisation_type = reg.type;
          }
          return mapped;
        }),
        success: true,
        message: "Successfully listed attendance.",
      });
    } catch (e) {
      console.error("[ListAttendance Error]", e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },

  // ----------------------
  // ListOrganizationAttendanceByMonth (day-wise for a month)
  // ----------------------
  ListOrganizationAttendanceByMonth: async (call, callback) => {
    try {
      const { organization_id, month } = call.request;

      if (!organization_id || organization_id.length !== 24) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Invalid organization_id",
        });
      }

      if (!month || !/^\d{4}-\d{2}$/.test(month)) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Month must be YYYY-MM",
        });
      }

      // Parse month
      const [yearStr, monthStr] = month.split("-");
      const year = Number(yearStr);
      const m = Number(monthStr) - 1;

      const from = new Date(year, m, 1);
      const to = new Date(year, m + 1, 1);

      // Fetch attendance for the entire org
      const records = await prisma.attendance.findMany({
        where: { deletedAt: null,
          organizationId: organization_id,
          date: { gte: from, lt: to },
        },
        include: {
          logs: true,
          employee: {
            include: {
              departmentAssignments: {
                where: { deletedAt: null },
                include: { department: { select: { name: true, parent: { select: { name: true } } } } },
                take: 1,
              },
            },
          },
          organization: true,
        },
        orderBy: { date: "asc" }
      });

      // Latest regularisation per attendance row.
      // PENDING wins over APPROVED so the UI can show "Requested" and disable
      // the action; REJECTED/CANCELLED falls back to "Regularise" (re-request).
      const regByAtt = new Map();
      if (records.length) {
        const regs = await prisma.attendanceRegularisation.findMany({
          where: {
            deletedAt: null,
            attendanceId: { in: records.map((r) => r.id) },
          },
          orderBy: { createdAt: "desc" },
        });
        const rank = { PENDING: 3, APPROVED: 2, REJECTED: 1, CANCELLED: 1 };
        for (const r of regs) {
          const prev = regByAtt.get(r.attendanceId);
          const rRank = rank[r.status] || 0;
          const pRank = prev ? rank[prev.status] || 0 : -1;
          if (!prev || rRank > pRank) regByAtt.set(r.attendanceId, r);
        }
      }

      // Recompute status/metrics per record (same as ListAttendance) so admin
      // and employee views use consistent values.
      const tzCache = new Map();
      const recomputed = [];
      for (const rec of records) {
        try {
          let tz = tzCache.get(rec.employeeId);
          if (!tz) {
            tz = rec.employee ? await resolveAttendanceTimezone(rec.employee) : HOST_TZ;
            tzCache.set(rec.employeeId, tz);
          }
          const d = new Date(rec.date);
          const shift = await getShiftForDate(rec.employeeId, rec.organizationId, d);
          const weeklyOffDay = await getWeeklyOffForDate(prisma, rec.employeeId, d);
          const computed = await computeAttendanceStatus({ attendance: rec, shift, weeklyOffDay, tz });
          recomputed.push(computed ? { ...rec, ...computed } : rec);
        } catch {
          recomputed.push(rec);
        }
      }

      // Group by day
      const dayMap = {};
      for (const rec of recomputed) {
        const day = localDayKey(rec.date);
        if (!dayMap[day]) dayMap[day] = [];

        const mapped = mapAttendanceToProto(rec);
        const reg = regByAtt.get(rec.id);
        if (reg) {
          mapped.regularisation_status = reg.status;
          mapped.regularisation_id = reg.id;
          mapped.regularisation_type = reg.type;
        }
        // expose break minutes (derived) for UI consistency
        const gross = Number(rec.grossHours || 0);
        const effective = Number(rec.effectiveHours || 0);
        mapped.break_minutes = Math.max(0, Math.round((gross - effective) * 60));
        dayMap[day].push(mapped);
      }

      const days = Object.keys(dayMap)
        .sort((a, b) => new Date(b) - new Date(a))   // DESC
        .map(date => ({
          date,
          attendance: dayMap[date],
        }));

      /* ------------------------------------------------------
          📊 COMPUTE MONTHLY STATISTICS
      ------------------------------------------------------ */

      let checkIns = [];
      let checkOuts = [];
      let totalGross = 0;
      let totalEffective = 0;
      let totalRecords = 0;
      let presentCount = 0;
      let lateCount = 0;

      const presentMap = {};
      const lateMap = {};

      for (const rec of records) {
        totalRecords++;

        if (rec.checkIn) checkIns.push(rec.checkIn);
        if (rec.checkOut) checkOuts.push(rec.checkOut);

        totalGross += rec.grossHours || 0;
        totalEffective += rec.effectiveHours || 0;

        if (rec.status === "PRESENT" || rec.status === "HALF_DAY") {
          presentCount++;
          presentMap[rec.employeeId] = (presentMap[rec.employeeId] || 0) + 1;
        }

        if (rec.lateArrivalMinutes > 0) {
          lateCount++;
          lateMap[rec.employeeId] = (lateMap[rec.employeeId] || 0) + 1;
        }
      }

      function averageTime(dates) {
        if (!dates.length) return "";

        const avg = new Date(
          dates.reduce((s, d) => s + d.getTime(), 0) / dates.length
        );

        return avg.toLocaleTimeString("en-IN", {
          hour: "2-digit",
          minute: "2-digit",
          hour12: true,
        });
      }

      // Most late employee
      let mostLateEmp = null;
      if (Object.keys(lateMap).length > 0) {
        mostLateEmp = Object.entries(lateMap).sort((a, b) => b[1] - a[1])[0][0];
      }

      // Best attendance employee
      let bestEmp = null;
      if (Object.keys(presentMap).length > 0) {
        bestEmp = Object.entries(presentMap).sort((a, b) => b[1] - a[1])[0][0];
      }

      const stats = {
        avg_check_in: averageTime(checkIns),
        avg_check_out: averageTime(checkOuts),
        avg_gross_hours: totalRecords ? (totalGross / totalRecords) : 0,
        avg_effective_hours: totalRecords ? (totalEffective / totalRecords) : 0,
        attendance_rate: totalRecords ? (presentCount / totalRecords) * 100 : 0,
        total_late: lateCount,
        most_late_employee: mostLateEmp,
        best_attendance_employee: bestEmp,
      };

      return callback(null, {
        days,
        stats,
        success: true,
      });

    } catch (e) {
      console.error("[GetOrganizationMonthlyAttendance Error]", e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal server error",
      });
    }
  },
  // ----------------------
  // Get Organization Attendance Report
  // ----------------------
  AttendanceReport: async (call, callback) => {
    try {
      console.log("➡️ AttendanceReport() request:", call.request);

      const {
        organization_id,
        department_id,
        designation_id,
        employee_id,
        start_date,
        end_date,
      } = call.request;

      // -----------------------
      // VALIDATE ORG ID
      // -----------------------
      if (!organization_id || organization_id.length !== 24) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Invalid organization_id",
        });
      }

      console.log("🟦 Creating attendance report entry...");

      // -----------------------
      // CREATE REPORT ENTRY
      // ✔ FIELD NAMES MUST BE CAMELCASE (Prisma client)
      // -----------------------
      const report = await prisma.attendanceReports.create({
        data: {
          organizationId:
            organization_id && organization_id !== "" ? organization_id : null,

          departmentId:
            department_id && department_id !== "" ? department_id : null,

          designationId:
            designation_id && designation_id !== "" ? designation_id : null,

          employeeId:
            employee_id && employee_id !== "" ? employee_id : null,

          startDate:
            start_date && start_date !== "" ? new Date(start_date) : null,

          endDate:
            end_date && end_date !== "" ? new Date(end_date) : null,

          status: "INITIATED",
          initiatedAt: new Date(),

          // MUST always provide because it's JSON?
          responseData: null,
        },
      });

      console.log("🟩 Report entry created:", report.id);

      // -----------------------
      // ENQUEUE JOB
      // -----------------------
      console.log("📌 Sending report to worker queue...");
      enqueueAttendanceReport(report.id);

      // -----------------------
      // RETURN RESPONSE
      // -----------------------
      return callback(null, {
        success: true,
        message: "Report generation started",
        report_id: report.id,
        status: "INITIATED",
      });

    } catch (error) {
      console.error("❌ [AttendanceReport Error]", error);

      return callback({
        code: grpc.status.INTERNAL,
        message: error.message || "Internal server error",
      });
    }
  },

  // ----------------------
  // List Attendance Reports
  // ----------------------
  ListAttendanceReports: async (call, callback) => {
    try {
      const { organization_id, page = 1, limit = 10 } = call.request;

      if (!organization_id || organization_id.length !== 24) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Invalid organization_id"
        });
      }

      const skip = (page - 1) * limit;

      const [reports, total] = await Promise.all([
        prisma.attendanceReports.findMany({
          where: {
            organizationId: organization_id,
          },
          orderBy: { initiatedAt: "desc" },
          skip,
          take: limit
        }),

        prisma.attendanceReports.count({
          where: {
            organizationId: organization_id,
          }
        })
      ]);

      const mapped = reports.map(r => ({
        id: r.id,
        organization_id: r.organizationId,
        department_id: r.departmentId || "",
        designation_id: r.designationId || "",
        employee_id: r.employeeId || "",
        status: r.status,
        start_date: r.startDate ? r.startDate.toISOString() : "",
        end_date: r.endDate ? r.endDate.toISOString() : "",
        initiated_at: r.initiatedAt ? r.initiatedAt.toISOString() : "",
        completed_at: r.completedAt ? r.completedAt.toISOString() : "",
        failing_reason: r.failingReason || "",
        pdf_url: r.pdfUrl || ""
      }));

      return callback(null, {
        reports: mapped,
        page,
        limit,
        total,
        success: true
      });

    } catch (error) {
      console.error("[ListAttendanceReports Error]", error);
      callback({
        code: grpc.status.INTERNAL,
        message: error.message || "Internal server error"
      });
    }
  },

  // ----------------------
  // Get Attendance Report Result
  // ----------------------
  GetAttendanceReportResult: async (call, callback) => {
    try {
      const { report_id } = call.request;

      if (!report_id || report_id.length !== 24) {
        return callback({
          code: grpc.status.INVALID_ARGUMENT,
          message: "Invalid report_id",
        });
      }

      const report = await prisma.attendanceReports.findUnique({
        where: { id: report_id }
      });

      if (!report) {
        return callback({
          code: grpc.status.NOT_FOUND,
          message: "Report not found",
        });
      }

      const mappedReport = {
        id: report.id,
        organization_id: report.organizationId || "",
        department_id: report.departmentId || "",
        designation_id: report.designationId || "",
        employee_id: report.employeeId || "",

        status: report.status,

        start_date: report.startDate ? report.startDate.toISOString() : "",
        end_date: report.endDate ? report.endDate.toISOString() : "",

        initiated_at: report.initiatedAt ? report.initiatedAt.toISOString() : "",
        started_at: report.startedAt ? report.startedAt.toISOString() : "",
        completed_at: report.completedAt ? report.completedAt.toISOString() : "",
        failed_at: report.failedAt ? report.failedAt.toISOString() : "",

        failing_reason: report.failingReason || "",

        responseData: JSON.stringify(report.responseData),
        pdf_url: report.pdfUrl
      };

      return callback(null, {
        report: mappedReport,
        success: true,
        message: "Report fetched successfully",
      });

    } catch (error) {
      console.error("[GetAttendanceReportResult Error]", error);
      return callback({
        code: grpc.status.INTERNAL,
        message: error.message || "Internal server error",
      });
    }
  },

  /* ============================================================
     Attendance Policy CRUD
  ============================================================ */

  CreateAttendancePolicy: async (call, callback) => {
    try {
      const data = call.request;
      const {
        organization_id,
        name,
        grace_minutes,
        half_day_minutes,
        full_day_minutes,
        allow_geo_checkin,
        allow_outside_geo,
        auto_mark_absent,
        checkin_buffer_min,
        checkout_buffer_min,
        rounding_strategy,
        overtime_allowed,
        min_overtime_minutes,
        allow_regularisation,
        regularisation_mode,
        max_regularisation_requests,
        regularisation_period,
        regularisation_window_days,
      } = data;

      const now = new Date();

      const policy = await prisma.attendancePolicies.create({
        data: {
          organizationId: organization_id,
          name,
          graceMinutes: grace_minutes ?? 10,
          halfDayMinutes: half_day_minutes ?? 240,
          fullDayMinutes: full_day_minutes ?? 480,
          allowGeoCheckIn: allow_geo_checkin ?? true,
          allowOutsideGeo: allow_outside_geo ?? false,
          autoMarkAbsent: auto_mark_absent ?? true,
          checkInBufferMin: checkin_buffer_min ?? 15,
          checkOutBufferMin: checkout_buffer_min ?? 15,
          roundingStrategy: rounding_strategy ?? "none",
          overtimeAllowed: overtime_allowed ?? false,
          minOvertimeMinutes: min_overtime_minutes ?? 30,
          allowRegularisation: allow_regularisation ?? true,
          regularisationMode: regularisation_mode ?? "BOTH",
          maxRegularisationRequests: max_regularisation_requests ?? null,
          regularisationPeriod: regularisation_period ?? "MONTHLY",
          regularisationWindowDays: regularisation_window_days ?? 30,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      });

      callback(null, {
        policy: {
          id: policy.id,
          organization_id: policy.organizationId,
          name: policy.name,
          grace_minutes: policy.graceMinutes ?? 0,
          half_day_minutes: policy.halfDayMinutes ?? 0,
          full_day_minutes: policy.fullDayMinutes ?? 0,
          allow_geo_checkin: policy.allowGeoCheckIn,
          allow_outside_geo: policy.allowOutsideGeo,
          auto_mark_absent: policy.autoMarkAbsent,
          checkin_buffer_min: policy.checkInBufferMin ?? 0,
          checkout_buffer_min: policy.checkOutBufferMin ?? 0,
          rounding_strategy: policy.roundingStrategy ?? "",
          overtime_allowed: policy.overtimeAllowed,
          min_overtime_minutes: policy.minOvertimeMinutes ?? 0,
          allow_regularisation: policy.allowRegularisation,
          regularisation_mode: policy.regularisationMode,
          max_regularisation_requests: policy.maxRegularisationRequests ?? null,
          regularisation_period: policy.regularisationPeriod,
          regularisation_window_days: policy.regularisationWindowDays ?? null,
          is_active: policy.isActive,
        },
        success: true,
        message: "Successfully created policy.",
      });
    } catch (e) {
      console.error("[CreateAttendancePolicy Error]", e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },

  UpdateAttendancePolicy: async (call, callback) => {
    try {
      const { policy_id, data } = call.request;

      const existing = await prisma.attendancePolicies.findUnique({
        where: { id: policy_id },
      });

      if (!existing || existing.deletedAt) {
        return callback({
          code: grpc.status.NOT_FOUND,
          message: "Attendance policy not found",
        });
      }

      const updated = await prisma.attendancePolicies.update({
        where: { id: policy_id },
        data: {
          name: data.name ?? existing.name,
          graceMinutes: data.grace_minutes ?? existing.graceMinutes,
          halfDayMinutes: data.half_day_minutes ?? existing.halfDayMinutes,
          fullDayMinutes: data.full_day_minutes ?? existing.fullDayMinutes,
          allowGeoCheckIn: data.allow_geo_checkin ?? existing.allowGeoCheckIn,
          allowOutsideGeo: data.allow_outside_geo ?? existing.allowOutsideGeo,
          autoMarkAbsent: data.auto_mark_absent ?? existing.autoMarkAbsent,
          checkInBufferMin:
            data.checkin_buffer_min ?? existing.checkInBufferMin,
          checkOutBufferMin:
            data.checkout_buffer_min ?? existing.checkOutBufferMin,
          roundingStrategy: data.rounding_strategy ?? existing.roundingStrategy,
          overtimeAllowed: data.overtime_allowed ?? existing.overtimeAllowed,
          minOvertimeMinutes:
            data.min_overtime_minutes ?? existing.minOvertimeMinutes,
          allowRegularisation:
            data.allow_regularisation ?? existing.allowRegularisation,
          regularisationMode:
            data.regularisation_mode ?? existing.regularisationMode,
          maxRegularisationRequests:
            data.max_regularisation_requests !== undefined
              ? data.max_regularisation_requests
              : existing.maxRegularisationRequests,
          regularisationPeriod:
            data.regularisation_period ?? existing.regularisationPeriod,
          regularisationWindowDays:
            data.regularisation_window_days !== undefined
              ? data.regularisation_window_days
              : existing.regularisationWindowDays,
          updatedAt: new Date(),
        },
      });

      callback(null, {
        policy: {
          id: updated.id,
          organization_id: updated.organizationId,
          name: updated.name,
          grace_minutes: updated.graceMinutes ?? 0,
          half_day_minutes: updated.halfDayMinutes ?? 0,
          full_day_minutes: updated.fullDayMinutes ?? 0,
          allow_geo_checkin: updated.allowGeoCheckIn,
          allow_outside_geo: updated.allowOutsideGeo,
          auto_mark_absent: updated.autoMarkAbsent,
          checkin_buffer_min: updated.checkInBufferMin ?? 0,
          checkout_buffer_min: updated.checkOutBufferMin ?? 0,
          rounding_strategy: updated.roundingStrategy ?? "",
          overtime_allowed: updated.overtimeAllowed,
          min_overtime_minutes: updated.minOvertimeMinutes ?? 0,
          allow_regularisation: updated.allowRegularisation,
          regularisation_mode: updated.regularisationMode,
          max_regularisation_requests:
            updated.maxRegularisationRequests ?? null,
          regularisation_period: updated.regularisationPeriod,
          regularisation_window_days: updated.regularisationWindowDays ?? null,
          is_active: updated.isActive,
        },
      });
    } catch (e) {
      console.error("[UpdateAttendancePolicy Error]", e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },

  ListAttendancePolicy: async (call, callback) => {
    try {
      const { organization_id } = call.request;
      const policies = await prisma.attendancePolicies.findMany({
        where: { deletedAt: null,
          organizationId: organization_id,
        },
        orderBy: { createdAt: "desc" },
      });

      callback(null, {
        policies: policies.map((p) => ({
          id: p.id,
          organization_id: p.organizationId,
          name: p.name,
          grace_minutes: p.graceMinutes ?? 0,
          half_day_minutes: p.halfDayMinutes ?? 0,
          full_day_minutes: p.fullDayMinutes ?? 0,
          allow_geo_checkin: p.allowGeoCheckIn,
          allow_outside_geo: p.allowOutsideGeo,
          auto_mark_absent: p.autoMarkAbsent,
          checkin_buffer_min: p.checkInBufferMin ?? 0,
          checkout_buffer_min: p.checkOutBufferMin ?? 0,
          rounding_strategy: p.roundingStrategy ?? "",
          overtime_allowed: p.overtimeAllowed,
          min_overtime_minutes: p.minOvertimeMinutes ?? 0,
          allow_regularisation: p.allowRegularisation,
          regularisation_mode: p.regularisationMode,
          max_regularisation_requests: p.maxRegularisationRequests ?? null,
          regularisation_period: p.regularisationPeriod,
          regularisation_window_days: p.regularisationWindowDays ?? null,
          is_active: p.isActive,
        })),
        success: true,
        message: "Policies fetched successfully",
      });
    } catch (e) {
      console.error("[ListAttendancePolicy Error]", e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },

  /* ============================================================
     Network Policy CRUD
  ============================================================ */

  CreateNetworkPolicy: async (call, callback) => {
    try {
      const { organization_id, name, enforce_on, allowed_ips } = call.request;

      const policy = await prisma.networkPolicies.create({
        data: {
          organizationId: organization_id,
          name,
          enforceOn: enforce_on || "ATTENDANCE",
          allowedIPs: allowed_ips || [],
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
        },
      });

      callback(null, {
        policy: {
          id: policy.id,
          organization_id: policy.organizationId,
          name: policy.name,
          enforce_on: policy.enforceOn,
          allowed_ips: policy.allowedIPs || [],
          created_at: policy.createdAt,
          updated_at: policy.updatedAt,
          deleted_at: policy.deletedAt,
        },
      });
    } catch (e) {
      console.error("[CreateNetworkPolicy Error]", e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },

  UpdateNetworkPolicy: async (call, callback) => {
    try {
      const { policy_id, data } = call.request;

      const existing = await prisma.networkPolicies.findUnique({
        where: { id: policy_id },
      });

      if (!existing || existing.deletedAt) {
        return callback({
          code: grpc.status.NOT_FOUND,
          message: "Network policy not found",
        });
      }

      const updated = await prisma.networkPolicies.update({
        where: { id: policy_id },
        data: {
          name: data.name ?? existing.name,
          enforceOn: data.enforce_on ?? existing.enforceOn,
          allowedIPs: data.allowed_ips?.length
            ? data.allowed_ips
            : existing.allowedIPs,
          updatedAt: new Date(),
        },
      });

      callback(null, {
        policy: {
          id: updated.id,
          organization_id: updated.organizationId,
          name: updated.name,
          enforce_on: updated.enforceOn,
          allowed_ips: updated.allowedIPs || [],
        },
      });
    } catch (e) {
      console.error("[UpdateNetworkPolicy Error]", e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },

  ListNetworkPolicy: async (call, callback) => {
    try {
      const { organization_id } = call.request;

      const policies = await prisma.networkPolicies.findMany({
        where: { deletedAt: null,
          organizationId: organization_id,
        },
        orderBy: { createdAt: "desc" },
      });

      callback(null, {
        policies: policies.map((p) => ({
          id: p.id,
          organization_id: p.organizationId,
          name: p.name,
          enforce_on: p.enforceOn,
          allowed_ips: p.allowedIPs || [],
        })),
      });
    } catch (e) {
      console.error("[ListNetworkPolicy Error]", e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },

  /* ============================================================
     GeoFence CRUD
  ============================================================ */

  CreateGeoFence: async (call, callback) => {
    try {
      const { organization_id, name, latitude, longitude, radius_meters } =
        call.request;

      const fence = await prisma.geoFences.create({
        data: {
          organizationId: organization_id,
          name,
          latitude,
          longitude,
          radiusMeters: radius_meters,
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
        },
      });

      callback(null, {
        geofence: {
          id: fence.id,
          organization_id: fence.organizationId,
          name: fence.name,
          latitude: fence.latitude,
          longitude: fence.longitude,
          radius_meters: fence.radiusMeters,
          created_at: fence.createdAt,
          updated_at: fence.updatedAt,
          deleted_at: fence.deletedAt,
        },
      });
    } catch (e) {
      console.error("[CreateGeoFence Error]", e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },

  UpdateGeoFence: async (call, callback) => {
    try {
      const { geofence_id, data } = call.request;

      const existing = await prisma.geoFences.findUnique({
        where: { id: geofence_id },
      });

      if (!existing || existing.deletedAt) {
        return callback({
          code: grpc.status.NOT_FOUND,
          message: "GeoFence not found",
        });
      }

      const updated = await prisma.geoFences.update({
        where: { id: geofence_id },
        data: {
          name: data.name ?? existing.name,
          latitude:
            typeof data.latitude === "number"
              ? data.latitude
              : existing.latitude,
          longitude:
            typeof data.longitude === "number"
              ? data.longitude
              : existing.longitude,
          radiusMeters:
            typeof data.radius_meters === "number"
              ? data.radius_meters
              : existing.radiusMeters,
          updatedAt: new Date(),
        },
      });

      callback(null, {
        geofence: {
          id: updated.id,
          organization_id: updated.organizationId,
          name: updated.name,
          latitude: updated.latitude,
          longitude: updated.longitude,
          radius_meters: updated.radiusMeters,
        },
      });
    } catch (e) {
      console.error("[UpdateGeoFence Error]", e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },

  ListGeoFence: async (call, callback) => {
    try {
      const { organization_id } = call.request;

      const fences = await prisma.geoFences.findMany({
        where: { deletedAt: null,
          organizationId: organization_id,
        },
        orderBy: { createdAt: "desc" },
      });

      callback(null, {
        geofences: fences.map((f) => ({
          id: f.id,
          organization_id: f.organizationId,
          name: f.name,
          latitude: f.latitude,
          longitude: f.longitude,
          radius_meters: f.radiusMeters,
        })),
      });
    } catch (e) {
      console.error("[ListGeoFence Error]", e);
      callback({
        code: grpc.status.INTERNAL,
        message: e.message || "Internal error",
      });
    }
  },
};

/* ------------------------------------------------------------------ */
/* 🧩 Graceful shutdown-aware main()                                  */
/* ------------------------------------------------------------------ */

async function main() {
  const server = new grpc.Server();

  server.addService(attendanceProto.AttendanceService.service, impl);
  // Phase 1 — Time Tracking Policy foundation on the same gRPC server.
  server.addService(
    timeTrackingPolicyProto.TimeTrackingPolicyService.service,
    timeTrackingPolicyImpl
  );
  server.addService(
    penalizationPolicyProto.PenalizationPolicyService.service,
    penalizationPolicyImpl
  );

  await new Promise((resolve, reject) => {
    server.bindAsync(
      `0.0.0.0:${PORT}`,
      grpc.ServerCredentials.createInsecure(),
      (err) => (err ? reject(err) : resolve())
    );
  });

  console.log(`[attendance-service] gRPC running on :${PORT}`);

  // Phase 2 — missing clock-out sweeper. Opt-in per environment via
  // ATTENDANCE_MISSING_PUNCH_SWEEP=1 (an operational kill-switch, not a
  // product policy field): without it, forgotten sessions are left untouched
  // and sweepMissingPunches() only runs when called directly (tests).
  // The close is idempotent and rule-derived — see missingPunchSweeper.js.
  if (process.env.ATTENDANCE_MISSING_PUNCH_SWEEP === "1") {
    const runSweep = () =>
      sweepMissingPunches().catch((e) =>
        console.error("[missingPunchSweeper]", e)
      );
    setTimeout(runSweep, 30 * 1000); // first pass shortly after boot
    setInterval(runSweep, 5 * 60 * 1000);
    console.log(
      "[attendance-service] missing-punch sweeper ENABLED (first run +30s, then every 5 min)"
    );
  } else {
    console.log(
      "[attendance-service] missing-punch sweeper disabled (set ATTENDANCE_MISSING_PUNCH_SWEEP=1 to enable)"
    );
  }

  const shutdown = async (signal) => {
    console.log(
      `\n[attendance-service] Received ${signal}, shutting down gracefully...`
    );

    try {
      server.tryShutdown((err) => {
        if (err) {
          console.error(
            "[attendance-service] Force closing due to error:",
            err
          );
          server.forceShutdown();
        } else {
          console.log("[attendance-service] gRPC server stopped.");
        }
      });

      await prisma.$disconnect();
      console.log("[attendance-service] Prisma disconnected.");
      process.exit(0);
    } catch (e) {
      console.error("[attendance-service] Error during shutdown:", e);
      process.exit(1);
    }
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[attendance-service] Fatal error:", err);
  process.exit(1);
});
