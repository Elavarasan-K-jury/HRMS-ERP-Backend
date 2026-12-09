#!/usr/bin/env node
// ============================================================================
// Batch holiday roll-out for attendance records.
//
// The Holidays tab (attendance/shifts → Holidays) is the source of truth for
// the organization's holiday calendar. This script:
//   1. Assigns the chosen holiday policy to every active employee that has no
//      holiday-policy assignment yet (org-wide calendar). This is what lets the
//      employee calendar / attendance logs load the holiday list.
//   2. Creates / updates the Attendance row for every holiday date (status
//      HOLIDAY, is_holiday = true) for every active employee.
//
// It NEVER overwrites days that were actually worked or otherwise protected:
//   - status REGULARISED
//   - mode ON_DUTY
//   - a row with a check-in / check-out punch
//
// Holiday metadata is copied onto the attendance row under `requests.holiday`
// ({ id, name, restricted }) so downstream consumers can label the day.
//
// Usage (run from hrms-backend/):
//   node scripts/backfill-holiday-attendance.mjs \
//        [--org <organizationId>] [--year YYYY] [--policy <id|name>]
//        [--skip-assign] [--skip-attendance] [--dry-run]
//
// Defaults: org 6a69e65fe80f3dd717545124, year 2026.
// ============================================================================

import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import dotenv from 'dotenv';
import { prisma } from '../packages/db/client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const DEFAULT_ORG = '6a69e65fe80f3dd717545124';
const DEFAULT_POLICY_NAME = 'New Holidays List';

function parseArgs(argv) {
  const args = {
    org: DEFAULT_ORG,
    year: 2026,
    policy: null,
    skipAssign: false,
    skipAttendance: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--org') args.org = argv[++i];
    else if (a === '--year') args.year = Number(argv[++i]);
    else if (a === '--policy') args.policy = argv[++i];
    else if (a === '--skip-assign') args.skipAssign = true;
    else if (a === '--skip-attendance') args.skipAttendance = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--help' || a === '-h') {
      console.log('See header comment for usage.');
      process.exit(0);
    }
  }
  if (!Number.isInteger(args.year) || args.year < 1970 || args.year > 9999) {
    throw new Error(`Invalid --year ${args.year}`);
  }
  return args;
}

function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}
function addDays(d, n) {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}
function dayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function localMidnight({ y, m, d }) {
  return new Date(y, m - 1, d);
}

/**
 * Holidays are stored as `new Date("YYYY-MM-DD")` → UTC midnight. Derive the
 * intended calendar date from the UTC components when the value is exactly at
 * UTC midnight; otherwise fall back to local components.
 */
function holidayParts(date) {
  const d = new Date(date);
  const utcMidnight =
    d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
  return utcMidnight
    ? { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() }
    : { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() };
}

function isRestricted(holiday) {
  return holiday.leaveOptional === true || holiday.type === 'RESTRICTED' || holiday.type === 'OPTIONAL';
}

async function resolvePolicy(args) {
  const where = { organizationId: args.org, deletedAt: null, isActive: true };

  if (args.policy) {
    const byId = await prisma.holidayPolicies.findFirst({ where: { id: args.policy, organizationId: args.org } });
    if (byId) return byId;
    const byName = await prisma.holidayPolicies.findFirst({
      where: { ...where, name: { equals: args.policy, mode: 'insensitive' } },
    });
    if (byName) return byName;
    throw new Error(`Holiday policy not found: ${args.policy}`);
  }

  const preferred = await prisma.holidayPolicies.findFirst({
    where: { ...where, name: { equals: DEFAULT_POLICY_NAME, mode: 'insensitive' } },
  });
  if (preferred) return preferred;

  const active = await prisma.holidayPolicies.findMany({ where });
  if (!active.length) throw new Error('No active holiday policy found for organization');

  // Fall back to the active policy with the most holidays in the target year.
  let best = active[0];
  let bestCount = -1;
  for (const p of active) {
    const count = await prisma.holidays.count({
      where: {
        organizationId: args.org,
        policyId: p.id,
        deletedAt: null,
        date: { gte: new Date(args.year, 0, 1), lt: new Date(args.year + 1, 0, 1) },
      },
    });
    if (count > bestCount) {
      best = p;
      bestCount = count;
    }
  }
  return best;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log(`[holiday-batch] org=${args.org} year=${args.year} dryRun=${args.dryRun} ` +
    `skipAssign=${args.skipAssign} skipAttendance=${args.skipAttendance}`);

  const policy = await resolvePolicy(args);
  console.log(`[holiday-batch] policy=${policy.name} (${policy.id})`);

  const employees = await prisma.organizationEmployees.findMany({
    where: { organizationId: args.org, deletedAt: null },
    select: { id: true, employeeCode: true, fullName: true },
  });
  const empById = new Map(employees.map((e) => [e.id, e]));

  const holidays = await prisma.holidays.findMany({
    where: {
      organizationId: args.org,
      policyId: policy.id,
      deletedAt: null,
      date: { gte: new Date(args.year, 0, 1), lt: new Date(args.year + 1, 0, 1) },
    },
    orderBy: { date: 'asc' },
  });
  console.log(`[holiday-batch] ${employees.length} employee(s), ${holidays.length} holiday(s)`);

  /* ------------------------------------------------------------------
   * 1. Ensure every active employee is assigned the chosen policy.
   * ------------------------------------------------------------------ */
  if (!args.skipAssign) {
    const existing = await prisma.employeeHolidayPolicyAssignment.findMany({
      where: { organizationId: args.org, deletedAt: null },
      select: { employeeId: true },
    });
    const assigned = new Set(existing.map((a) => a.employeeId));
    const toAssign = employees.filter((e) => !assigned.has(e.id));

    if (toAssign.length) {
      console.log(`[holiday-batch] assigning policy to ${toAssign.length} employee(s) without a holiday policy`);
      if (!args.dryRun) {
        await prisma.employeeHolidayPolicyAssignment.createMany({
          data: toAssign.map((e) => ({
            organizationId: args.org,
            policyId: policy.id,
            employeeId: e.id,
            effectiveFrom: new Date(args.year, 0, 1),
            note: 'Org-wide holiday calendar (backfilled)',
            changeType: 'ASSIGNMENT',
            deletedAt: null,
          })),
        });
      }
    } else {
      console.log('[holiday-batch] all employees already have a holiday policy assignment');
    }
  }

  /* ------------------------------------------------------------------
   * 2. Create / update Attendance rows for each holiday date.
   * ------------------------------------------------------------------ */
  if (args.skipAttendance) {
    console.log('[holiday-batch] attendance roll-out skipped');
    await prisma.$disconnect();
    return;
  }

  const from = new Date(args.year, 0, 1);
  const to = new Date(args.year + 1, 0, 1);
  const rows = await prisma.attendance.findMany({
    where: { organizationId: args.org, deletedAt: null, date: { gte: from, lt: to } },
    orderBy: [{ employeeId: 'asc' }, { date: 'asc' }],
    select: {
      id: true, employeeId: true, date: true, status: true, mode: true,
      checkIn: true, checkOut: true, requests: true,
    },
  });
  const byKey = new Map();
  for (const r of rows) {
    const key = `${r.employeeId}|${dayKey(startOfDay(r.date))}`;
    if (!byKey.has(key)) byKey.set(key, r);
  }

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let protectedCount = 0;
  const changes = [];

  for (const emp of employees) {
    for (const holiday of holidays) {
      const parts = holidayParts(holiday.date);
      const d = localMidnight(parts);
      const key = `${emp.id}|${dayKey(d)}`;
      const existing = byKey.get(key);
      const restricted = isRestricted(holiday);
      const meta = { holiday: { id: holiday.id, name: holiday.name, restricted } };

      if (existing) {
        const hasPunch = Boolean(existing.checkIn || existing.checkOut);
        const isProtected = existing.status === 'REGULARISED' ||
          String(existing.mode || '').toUpperCase() === 'ON_DUTY' ||
          hasPunch;
        if (isProtected) {
          protectedCount++;
          continue;
        }
        if (existing.status === 'HOLIDAY' && existing.requests?.holiday?.id === holiday.id) {
          unchanged++;
          continue;
        }
        changes.push({
          employee: emp.employeeCode,
          date: dayKey(d),
          action: 'UPDATE',
          from: existing.status,
          to: 'HOLIDAY',
          holiday: holiday.name,
          restricted,
        });
        if (!args.dryRun) {
          await prisma.attendance.update({
            where: { id: existing.id },
            data: {
              status: 'HOLIDAY',
              isHoliday: true,
              requests: { ...(existing.requests || {}), ...meta },
            },
          });
        }
        updated++;
      } else {
        changes.push({
          employee: emp.employeeCode,
          date: dayKey(d),
          action: 'CREATE',
          from: '(none)',
          to: 'HOLIDAY',
          holiday: holiday.name,
          restricted,
        });
        if (!args.dryRun) {
          await prisma.attendance.create({
            data: {
              organizationId: args.org,
              employeeId: emp.id,
              date: d,
              status: 'HOLIDAY',
              isHoliday: true,
              requests: meta,
              // Prisma+Mongo: an unset optional field is stored as MISSING, which
              // the app's `deletedAt: null` filters do NOT match. Set explicitly.
              deletedAt: null,
            },
          });
        }
        created++;
      }
    }
  }

  if (changes.length) console.table(changes);
  console.log(`[holiday-batch] created=${created} updated=${updated} unchanged=${unchanged} ` +
    `protected(skipped)=${protectedCount}` + (args.dryRun ? ' (dry run — no writes)' : ''));

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error('[holiday-batch] FAILED', e);
  try { await prisma.$disconnect(); } catch {}
  process.exit(1);
});
