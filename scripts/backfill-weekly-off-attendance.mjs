#!/usr/bin/env node
// ============================================================================
// Batch weekly-off correction for attendance records.
//
// The Weekly Offs page (attendance/shifts → Weekly Offs) can configure
// occurrence-based rules such as "1st & 3rd Saturdays + all Sundays". The
// attendance engine now resolves these frequency-aware (see
// services/attendance-service/weeklyOff.js). Existing attendance rows that
// were generated before that fix may still show ABSENT/PENDING on a real week
// off (or WEEKLY_OFF on a working alternate Saturday). This script corrects
// those rows in place, per employee's ACTIVE weekly-off assignment.
//
// It NEVER touches the shift module and never rewrites punch logs — only the
// attendance row `status`.
//
// Usage (run from hrms-backend/):
//   node scripts/backfill-weekly-off-attendance.mjs \
//        [--org <organizationId>] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
//        [--month YYYY-MM] [--create-missing] [--dry-run]
//
// Defaults: org 6a69e65fe80f3dd717545124, last 60 days through today.
//   --dry-run         report what would change without writing.
//   --create-missing  also insert WEEKLY_OFF rows for week-off days that have
//                     no attendance record in range (off by default).
// ============================================================================

import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import dotenv from 'dotenv';
import { prisma } from '../packages/db/client.js';
import {
  resolveWeeklyOffForDate,
  DAY_NAMES,
} from '../services/attendance-service/weeklyOff.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const DEFAULT_ORG = '6a69e65fe80f3dd717545124';
const PROTECTED_STATUSES = new Set(['REGULARISED', 'WEEKLY_OFF', 'HALF_DAY']);

function parseArgs(argv) {
  const args = { org: DEFAULT_ORG, from: null, to: null, month: null, createMissing: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--org') args.org = argv[++i];
    else if (a === '--from') args.from = argv[++i];
    else if (a === '--to') args.to = argv[++i];
    else if (a === '--month') args.month = argv[++i];
    else if (a === '--create-missing') args.createMissing = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--help' || a === '-h') {
      console.log('See header comment for usage.');
      process.exit(0);
    }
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

function resolveRange(args) {
  if (args.month) {
    const m = String(args.month).match(/^(\d{4})-(\d{2})$/);
    if (!m) throw new Error(`Invalid --month ${args.month} (expected YYYY-MM)`);
    const from = new Date(Number(m[1]), Number(m[2]) - 1, 1);
    const to = new Date(Number(m[1]), Number(m[2]), 1); // exclusive
    return { from, to };
  }
  const to = args.to ? addDays(startOfDay(args.to), 1) : addDays(startOfDay(new Date()), 1);
  const from = args.from ? startOfDay(args.from) : addDays(startOfDay(new Date()), -60);
  return { from, to };
}

function desiredWeekOffStatus(weeklyOff) {
  const type = String(weeklyOff?.day_type || weeklyOff?.type || 'FULL_DAY').toUpperCase();
  return type === 'FIRST_HALF' || type === 'SECOND_HALF' ? 'HALF_DAY' : 'WEEKLY_OFF';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { from, to } = resolveRange(args);

  console.log(`[weekly-off-batch] org=${args.org} range=${dayKey(from)}..${dayKey(addDays(to, -1))} ` +
    `dryRun=${args.dryRun} createMissing=${args.createMissing}`);

  const employees = await prisma.organizationEmployees.findMany({
    where: { organizationId: args.org, deletedAt: null },
    select: { id: true, employeeCode: true, fullName: true },
  });
  const empById = new Map(employees.map((e) => [e.id, e]));

  const rows = await prisma.attendance.findMany({
    where: { organizationId: args.org, deletedAt: null, date: { gte: from, lt: to } },
    orderBy: [{ employeeId: 'asc' }, { date: 'asc' }],
    select: { id: true, employeeId: true, date: true, status: true, mode: true, checkIn: true, checkOut: true },
  });

  console.log(`[weekly-off-batch] ${rows.length} attendance row(s) in range`);

  let updated = 0;
  let reverted = 0;
  let skipped = 0;
  let unchanged = 0;
  const changes = [];

  for (const row of rows) {
    const emp = empById.get(row.employeeId);
    if (!emp) { skipped++; continue; }

    const assignment = await prisma.employeeWeeklyOffAssignment.findFirst({
      where: {
        deletedAt: null,
        employeeId: row.employeeId,
        effectiveFrom: { lte: new Date(row.date) },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(row.date) } }],
      },
      orderBy: { effectiveFrom: 'desc' },
      include: { weeklyOffPolicy: true },
    });
    const weeklyOff = resolveWeeklyOffForDate(assignment?.weeklyOffPolicy?.offDays, new Date(row.date));

    if (weeklyOff) {
      const desired = desiredWeekOffStatus(weeklyOff);
      if (row.status === 'REGULARISED') { skipped++; continue; }
      if (String(row.mode || '').toUpperCase() === 'ON_DUTY') { skipped++; continue; }
      if (row.status === desired) { unchanged++; continue; }

      changes.push({
        employee: emp.employeeCode,
        date: dayKey(new Date(row.date)),
        dow: DAY_NAMES[new Date(row.date).getDay()],
        from: row.status,
        to: desired,
        rule: `${weeklyOff.day_of_week}:${weeklyOff.frequency}/${weeklyOff.day_type}`,
      });
      if (!args.dryRun) {
        await prisma.attendance.update({ where: { id: row.id }, data: { status: desired } });
      }
      updated++;
    } else if (row.status === 'WEEKLY_OFF') {
      // Was marked off but the frequency rule says this is a working day.
      let desired;
      if (row.checkIn || row.checkOut) desired = 'PRESENT';
      else {
        const dStart = startOfDay(new Date(row.date));
        const dEnd = addDays(dStart, 1);
        const leave = await prisma.leaveRequests.findFirst({
          where: {
            deletedAt: null,
            employeeId: row.employeeId,
            startDate: { lt: dEnd },
            endDate: { gte: dStart },
            status: 'APPROVED',
          },
          select: { id: true },
        });
        desired = leave ? 'LEAVE' : 'PENDING';
      }
      changes.push({
        employee: emp.employeeCode,
        date: dayKey(new Date(row.date)),
        dow: DAY_NAMES[new Date(row.date).getDay()],
        from: row.status,
        to: desired,
        rule: 'not-a-week-off',
      });
      if (!args.dryRun) {
        await prisma.attendance.update({ where: { id: row.id }, data: { status: desired } });
      }
      reverted++;
    } else {
      unchanged++;
    }
  }

  if (args.createMissing) {
    const existing = new Set(rows.map((r) => `${r.employeeId}|${dayKey(new Date(r.date))}`));
    let created = 0;
    for (const emp of employees) {
      for (let d = startOfDay(from); d < to; d = addDays(d, 1)) {
        const key = `${emp.id}|${dayKey(d)}`;
        if (existing.has(key)) continue;
        const assignment = await prisma.employeeWeeklyOffAssignment.findFirst({
          where: {
            deletedAt: null,
            employeeId: emp.id,
            effectiveFrom: { lte: new Date(d) },
            OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(d) } }],
          },
          orderBy: { effectiveFrom: 'desc' },
          include: { weeklyOffPolicy: true },
        });
        const weeklyOff = resolveWeeklyOffForDate(assignment?.weeklyOffPolicy?.offDays, new Date(d));
        if (!weeklyOff) continue;
        const status = desiredWeekOffStatus(weeklyOff);
        changes.push({
          employee: emp.employeeCode,
          date: dayKey(d),
          dow: DAY_NAMES[d.getDay()],
          from: '(none)',
          to: status,
          rule: `${weeklyOff.day_of_week}:${weeklyOff.frequency}/${weeklyOff.day_type}`,
        });
        if (!args.dryRun) {
          await prisma.attendance.create({
            data: {
              organizationId: args.org,
              employeeId: emp.id,
              date: startOfDay(d),
              status,
              // Prisma+Mongo: an unset optional field is stored as MISSING, which
              // the app's `deletedAt: null` filters do NOT match. Set it explicitly
              // so the row is visible everywhere.
              deletedAt: null,
            },
          });
        }
        created++;
      }
    }
    console.log(`[weekly-off-batch] created ${created} week-off row(s)`);
  }

  if (changes.length) {
    console.table(changes);
  }
  console.log(`[weekly-off-batch] updated=${updated} reverted=${reverted} unchanged=${unchanged} skipped=${skipped}` +
    (args.dryRun ? ' (dry run — no writes)' : ''));

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error('[weekly-off-batch] FAILED', e);
  try { await prisma.$disconnect(); } catch {}
  process.exit(1);
});
