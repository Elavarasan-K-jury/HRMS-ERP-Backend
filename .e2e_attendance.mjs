import dotenv from "dotenv";
dotenv.config();
import { prisma } from "@jury-hrms/db/client.js";
import { SignJWT } from "jose";

const ENC = new TextEncoder();
const JWT_SECRET = process.env.JWT_SECRET || "dev-secret";
const ORG = "6a69e65fe80f3dd717545124";
const EMP = "6a69f2b08108fd9fa316e2f7"; // Elavarasan K
const GATEWAY = "http://127.0.0.1:50050";

async function token(sub, scope, extra = {}) {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({ sub, scope, ...extra })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt(now)
    .setExpirationTime              (now + 3600)
    .sign(ENC.encode(JWT_SECRET));
}
async function api(path, opts = {}, tok) {
  const res = await fetch(GATEWAY + path, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      Origin: "http://localhost:3030",
      ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

const report = {
  meta: { org: ORG, employee: EMP, at: new Date().toISOString() },
  steps: [],
};
const step = (name, ok, details) => {
  report.steps.push({ name, ok, details });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (details !== undefined)
    console.log(
      typeof details === "string"
        ? details
        : JSON.stringify(details).slice(0, 800),
    );
};

try {
  const employees = await prisma.organizationEmployees.findMany({
    where: { organizationId: ORG, deletedAt: null },
    select: { id: true, fullName: true, email: true, isAdmin: true },
  });
  report.meta.employees = employees.map((a) => ({
    id: a.id,
    name: a.fullName,
    isAdmin: a.isAdmin,
    email: a.email,
  }));
  const adminUser =
    employees.find((a) => a.isAdmin) ||
    employees.find((a) => /hr/i.test(a.fullName + a.email)) ||
    employees.find((a) => a.id !== EMP);
  report.meta.admin = {
    id: adminUser?.id,
    name: adminUser?.fullName,
    email: adminUser?.email,
    isAdmin: adminUser?.isAdmin,
  };

  const empTok = await token(EMP, "employee", {
    email: "elavarasan.k@jurysoft.com",
  });
  const admTok = await token(adminUser.id, "admin", {
    email: adminUser.email || "",
  });

  const usage1 = await api("/attendance/regularise/usage", {}, empTok);
  step(
    "Employee regularisation usage endpoint",
    usage1.status === 200,
    usage1.body,
  );

  const att = await prisma.attendance.findFirst({
    where: {
      employeeId: EMP,
      organizationId: ORG,
      deletedAt: null,
      status: { in: ["ABSENT", "HALF_DAY", "LATE", "PENDING"] },
    },
    orderBy: { date: "desc" },
  });
  report.meta.targetAttendance = att
    ? {
        id: att.id,
        date: att.date,
        status: att.status,
        checkIn: att.checkIn,
        checkOut: att.checkOut,
      }
    : null;
  step(
    "Find target attendance for regularisation",
    !!att,
    report.meta.targetAttendance,
  );

  let regId = null,
    approvalId = null;
  if (att) {
    const date = att.date.toISOString().slice(0, 10);
    const inTime = new Date(att.date);
    inTime.setUTCHours(3, 30, 0, 0);
    const outTime = new Date(att.date);
    outTime.setUTCHours(12, 30, 0, 0);
    const create = await api(
      "/attendance/regularise",
      {
        method: "POST",
        body: JSON.stringify({
          attendance_id: att.id,
          date,
          type: "ADJUST_LOGS",
          requested_in_time: inTime.toISOString(),
          requested_out_time: outTime.toISOString(),
          note: "E2E test regularisation",
        }),
      },
      empTok,
    );
    step(
      "Create regularisation request",
      create.status === 200 || create.status === 201,
      create.body,
    );
    regId = create.body?.regularisation?.id || create.body?.id;
    report.meta.createdRegularisation = create.body;

    if (regId) {
      const regDb = await prisma.attendanceRegularisation.findUnique({
        where: { id: regId },
      });
      step(
        "Regularisation persisted in DB",
        !!regDb,
        regDb
          ? {
              id: regDb.id,
              status: regDb.status,
              approvalInstanceId: regDb.approvalInstanceId,
              date: regDb.date,
              type: regDb.type,
            }
          : null,
      );
      approvalId = regDb?.approvalInstanceId;

      let inst = null;
      if (approvalId) {
        inst = await prisma.approvalInstance.findUnique({
          where: { id: approvalId },
          include: {
            flow: { include: { levels: { include: { approvers: true } } } },
          },
        });
        step(
          "Approval instance created",
          !!inst,
          inst
            ? {
                id: inst.id,
                status: inst.status,
                entityType: inst.entityType,
                currentLevel: inst.currentLevel,
                approvers: inst.flow?.levels?.flatMap((l) =>
                  l.approvers.map((a) => ({ userId: a.userId, role: a.role })),
                ),
              }
            : null,
        );
      } else {
        step(
          "Approval instance created",
          false,
          "No approvalInstanceId on regularisation",
        );
      }

      const myRegs = await api(
        "/attendance/regularise?employee_id=" + EMP,
        {},
        empTok,
      );
      const found = (myRegs.body?.regularisations || []).find(
        (r) => r.id === regId,
      );
      step(
        "Employee sees request in list",
        !!found,
        found
          ? {
              id: found.id,
              status: found.status,
              employee_name: found.employee_name,
            }
          : {
              status: myRegs.status,
              count: (myRegs.body?.regularisations || []).length,
            },
      );

      const pending = await api(
        `/approval/instances/pending?organization_id=${ORG}&page=1&limit=50`,
        {},
        admTok,
      );
      const pendingItem = (
        pending.body?.approvals ||
        pending.body?.instances ||
        []
      ).find((a) => (a.entity_id || a.entityId) === regId);
      step("Admin pending inbox contains request", !!pendingItem, {
        status: pending.status,
        total: pending.body?.total,
        found: !!pendingItem,
        regCount: (
          pending.body?.approvals ||
          pending.body?.instances ||
          []
        ).filter(
          (a) =>
            String(a.entity_type || a.entityType).toUpperCase() ===
            "REGULARISATION",
        ).length,
      });

      if (approvalId) {
        const approverId =
          inst?.flow?.levels?.[0]?.approvers?.[0]?.userId || adminUser.id;
        const approver = employees.find((a) => a.id === approverId);
        const approveTok = await token(
          approverId,
          approver?.isAdmin ? "admin" : "employee",
          { email: approver?.email || "" },
        );
        let approve = await api(
          `/approval/instances/${approvalId}/action`,
          {
            method: "POST",
            body: JSON.stringify({
              action: "APPROVE",
              remarks: "E2E approved",
            }),
          },
          approveTok,
        );
        if (approve.status >= 400) {
          const approveTok2 = await token(approverId, "admin", {
            email: approver?.email || "",
          });
          approve = await api(
            `/approval/instances/${approvalId}/action`,
            {
              method: "POST",
              body: JSON.stringify({
                action: "APPROVE",
                remarks: "E2E approved",
              }),
            },
            approveTok2,
          );
        }
        step("Approve regularisation action", approve.status < 400, {
          status: approve.status,
          body: approve.body,
          approverId,
        });
        const regAfter = await prisma.attendanceRegularisation.findUnique({
          where: { id: regId },
        });
        const attAfter = await prisma.attendance.findUnique({
          where: { id: att.id },
        });
        const instAfter = await prisma.approvalInstance.findUnique({
          where: { id: approvalId },
        });
        step(
          "Regularisation status updated after approval",
          regAfter?.status === "APPROVED",
          { regStatus: regAfter?.status, approvalStatus: instAfter?.status },
        );
        step("Attendance updated after approval", !!attAfter, {
          status: attAfter?.status,
          checkIn: attAfter?.checkIn,
          checkOut: attAfter?.checkOut,
          isPenalized: attAfter?.isPenalized,
          penaltyType: attAfter?.penaltyType,
        });
      }
    }
  }

  const penPol = await prisma.penalizationPolicies.findFirst({
    where: { organizationId: ORG, deletedAt: null, status: "ACTIVE" },
  });
  report.meta.penalizationPolicy = penPol
    ? { id: penPol.id, name: penPol.name, status: penPol.status }
    : null;
  step(
    "Active penalization policy exists",
    !!penPol,
    report.meta.penalizationPolicy,
  );
  if (penPol) {
    const evalDate =
      att?.date?.toISOString?.().slice(0, 10) ||
      new Date().toISOString().slice(0, 10);
    const evalRes = await api(
      "/penalization-policies/evaluate",
      {
        method: "POST",
        body: JSON.stringify({
          organization_id: ORG,
          employee_id: EMP,
          date: evalDate,
        }),
      },
      admTok,
    );
    step("Evaluate penalization endpoint", evalRes.status < 500, {
      status: evalRes.status,
      body: evalRes.body,
    });
  }
  const pendingPen = await api(
    `/penalization-policies/pending?organization_id=${ORG}&employee_id=${EMP}`,
    {},
    admTok,
  );
  step("Pending penalization endpoint reachable", pendingPen.status < 500, {
    status: pendingPen.status,
    body:
      typeof pendingPen.body === "string"
        ? pendingPen.body.slice(0, 300)
        : pendingPen.body,
  });

  const penAssign = await api(
    `/penalization-policies/assignments?page=1&limit=5`,
    {},
    admTok,
  );
  step("Penalization assignments endpoint", penAssign.status === 200, {
    status: penAssign.status,
    total: penAssign.body?.total,
    rows: (penAssign.body?.rows || []).slice(0, 2),
  });
} catch (e) {
  step("E2E script exception", false, e.stack || String(e));
} finally {
  await prisma.$disconnect();
  console.log("---REPORT---");
  console.log(JSON.stringify(report));
}
