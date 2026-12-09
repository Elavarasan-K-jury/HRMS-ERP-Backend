// ============================================================================
// Weekly Off resolution — frequency aware.
//
// WeeklyOffPolicy.offDays stores the dual-compat shape:
//   [{ day, type, day_of_week, day_offs: [{ frequency, day_type }] }]
// where `frequency` selects WHICH occurrences of a weekday in the month are an
// off day (ALL / FIRST / SECOND / THIRD / FOURTH / FIFTH / LAST). This is how
// "1st & 3rd Saturdays" (alternate Saturdays) are configured on the
// attendance/shifts Weekly Offs page.
//
// The attendance engine MUST honour the frequency; matching only the weekday
// name incorrectly turns every Saturday into a weekly off. This module is the
// single resolver used by status computation and by the batch backfill.
// ============================================================================

const DAY_NAMES = ["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"];
const DAY_TYPES = ["FULL_DAY", "FIRST_HALF", "SECOND_HALF"];
const FREQUENCY_COUNT = { FIRST: 1, SECOND: 2, THIRD: 3, FOURTH: 4, FIFTH: 5 };

/** 1-based nth occurrence of this weekday within the month (local calendar). */
function occurrenceInMonth(date) {
  return Math.floor((date.getDate() - 1) / 7) + 1;
}

/** True when this is the final occurrence of its weekday in the month. */
function isLastOccurrenceInMonth(date) {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 7);
  return next.getMonth() !== date.getMonth();
}

function frequencyMatches(frequency, date) {
  const f = String(frequency || "ALL").toUpperCase();
  if (f === "ALL") return true;
  if (f === "LAST") return isLastOccurrenceInMonth(date);
  const n = FREQUENCY_COUNT[f];
  if (!n) return true; // unknown frequency → conservative ALL match
  return occurrenceInMonth(date) === n;
}

function normalizeDayType(value, fallback = "FULL_DAY") {
  const t = String(value || "").toUpperCase();
  return DAY_TYPES.includes(t) ? t : fallback;
}

/**
 * Resolve the weekly-off config for a single `offDays` entry against a date.
 * @returns {null|{frequency:string, day_type:string}}
 */
function matchDayEntry(entry, date) {
  if (!entry || typeof entry !== "object") return null;

  const dayOffs = Array.isArray(entry.day_offs) ? entry.day_offs : [];
  if (!dayOffs.length) {
    // Legacy shape { day, type } → treated as every occurrence.
    if (!entry.type) return null;
    return { frequency: "ALL", day_type: normalizeDayType(entry.type) };
  }

  for (const off of dayOffs) {
    if (!off) continue;
    const frequency = String(off.frequency || "ALL").toUpperCase();
    if (!frequencyMatches(frequency, date)) continue;
    return {
      frequency,
      day_type: normalizeDayType(off.day_type, normalizeDayType(entry.type)),
    };
  }
  return null;
}

/**
 * Resolve weekly off from a policy's offDays array for a given date.
 * @returns {null|{day_of_week:string, frequency:string, day_type:string, type:string}}
 */
function resolveWeeklyOffForDate(offDays, date) {
  if (!Array.isArray(offDays) || !offDays.length || !date) return null;

  const dayOfWeek = DAY_NAMES[date.getDay()];
  const entry = offDays.find((d) => {
    if (!d || typeof d !== "object") return false;
    const raw = String(d.day_of_week || d.day || "").toUpperCase();
    return raw === dayOfWeek;
  });
  if (!entry) return null;

  const matched = matchDayEntry(entry, date);
  if (!matched) return null;

  return {
    day_of_week: dayOfWeek,
    frequency: matched.frequency,
    day_type: matched.day_type,
    // legacy consumer field used by computeAttendanceStatus
    type: matched.day_type,
  };
}

/**
 * Fetch the employee's active weekly-off assignment and resolve the day.
 * `date` is a business-date (local calendar) as used across the attendance
 * engine. Assignment windows are inclusive on both ends (open ended = null).
 */
async function getWeeklyOffForDate(prisma, employeeId, date) {
  try {
    const assignment = await prisma.employeeWeeklyOffAssignment.findFirst({
      where: {
        deletedAt: null,
        employeeId,
        effectiveFrom: { lte: date },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: date } }],
      },
      orderBy: { effectiveFrom: "desc" },
      include: { weeklyOffPolicy: true },
    });

    const offDays = assignment?.weeklyOffPolicy?.offDays;
    if (!offDays) return null;

    return resolveWeeklyOffForDate(offDays, date);
  } catch (error) {
    console.log(`getWeeklyOffForDate(${employeeId}, ${date})`, error);
    return null;
  }
}

export {
  DAY_NAMES,
  DAY_TYPES,
  occurrenceInMonth,
  isLastOccurrenceInMonth,
  frequencyMatches,
  matchDayEntry,
  resolveWeeklyOffForDate,
  getWeeklyOffForDate,
};
