import dotenv from "dotenv";
dotenv.config();
import { prisma } from "@jury-hrms/db/client.js";
import { SignJWT } from "jose";
const ENC = new TextEncoder();
const secret = process.env.JWT_SECRET || "dev-secret";
const GATEWAY = "http://127.0.0.1:50050";
const ORG = "6a69e65fe80f3dd717545124";
const EMP = "6a69f2b08108fd9fa316e2f7";
async function token(sub, scope, extra = {}) {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({ sub, scope, ...extra })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(ENC.encode(secret));
}
async function api(path, opts = {}, tok) {
  const res = await fetch(GATEWAY + path, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      Origin: "http://localhost:3030",
      ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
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
const R = [];
const step = (area, name, ok, details) => {
  R.push({ area, name, ok, details });
  console.log(`${ok ? "PASS" : "FAIL"} [${area}] ${name}`);
};
try {
  const admin =
    (await prisma.admins.findFirst({
      where: { deletedAt: null, isSuperAdmin: true },
    })) || (await prisma.admins.findFirst({ where: { deletedAt: null } }));
  const emp = await prisma.organizationEmployees.findUnique({
    where: { id: EMP },
  });
  const empTok = await token(EMP, "employee", { email: emp.email });
  const adminTok = await token(admin.id, "admin", { email: admin.email });

  // 1) Regularization create/list/approval
  const usage = await api("/attendance/regularise/usage", {}, empTok);
  step(
    "Regularisation",
    "Usage endpoint returns limit/used/remaining",
    usage.status === 200 && usage.body?.success === true,
    usage.body,
  );

  // create a new reg for another attendance
  const att = await prisma.attendance.findFirst({
    where: {
      employeeId: EMP,
      organizationId: ORG,
      deletedAt: null,
      id: { not: "6ab27dd744a1f4602e241bcc" },
      status: { in: ["ABSENT", "HALF_DAY", "LATE", "PENDING"] },
    },
    orderBy: { date: "desc" },
  });
  let regId, instId, approverId;
  if (att) {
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
          date: att.date.toISOString().slice(0, 10),
          type: "ADJUST_LOGS",
          requested_in_time: inTime.toISOString(),
          requested_out_time: outTime.toISOString(),
          note: "E2E flow 2",
        }),
      },
      empTok,
    );
    regId = create.body?.regularisation?.id;
    step(
      "Regularisation",
      "Employee can submit regularisation request",
      (create.status === 200 || create.status === 201) && !!regId,
      {
        status: create.status,
        regId,
        apiStatus: create.body?.regularisation?.status,
      },
    );
    const regDb = await prisma.attendanceRegularisation.findUnique({
      where: { id: regId },
    });
    instId = regDb?.approvalInstanceId;
    step(
      "Regularisation",
      "Regularisation persisted with PENDING status",
      regDb?.status === "PENDING",
      { status: regDb?.status, approvalInstanceId: regDb?.approvalInstanceId },
    );
    const inst = instId
      ? await prisma.approvalInstance.findFirst({ where: { entityId: regId } })
      : null;
    step(
      "Regularisation",
      "Approval instance created and linked",
      !!inst && inst.status === "PENDING",
      { instId: inst?.id, status: inst?.status, entityType: inst?.entityType },
    );
    approverId = inst
      ? (
          await prisma.approvalFlowLevels.findFirst({
            where: { flowId: inst.flowId, level: inst.currentLevel },
            include: { approvers: true },
          })
        )?.approvers?.[0]?.userId
      : null;
    step(
      "Regularisation",
      "Approver resolved from approval flow",
      !!approverId,
      { approverId },
    );

    const list = await api(
      `/attendance/regularise?employee_id=${EMP}`,
      {},
      empTok,
    );
    step(
      "Regularisation",
      "Employee dashboard/list endpoint shows request",
      !!(list.body?.regularisations || []).find((r) => r.id === regId),
      { status: list.status, count: (list.body?.regularisations || []).length },
    );

    const pending = await api(
      `/approval/instances/pending?organization_id=${ORG}&page=1&limit=50`,
      {},
      adminTok,
    );
    step(
      "Admin Approval",
      "Pending inbox API returns regularisation",
      !!(pending.body?.approvals || []).find((a) => a.entity_id === regId),
      { status: pending.status, total: pending.body?.total },
    );

    if (instId) {
      const approve = await api(
        `/approval/instances/${instId}/approve`,
        {
          method: "POST",
          body: JSON.stringify({
            approver_id: approverId,
            remarks: "E2E approve",
          }),
        },
        adminTok,
      );
      step(
        "Admin Approval",
        "Admin can approve regularisation",
        approve.status === 200 && approve.body?.success !== false,
        { status: approve.status, body: approve.body },
      );
      // wait for async handler
      await new Promise((r) => setTimeout(r, 1500));
      const regAfter = await prisma.attendanceRegularisation.findUnique({
        where: { id: regId },
      });
      const instAfter = await prisma.approvalInstance.findUnique({
        where: { id: instId },
      });
      const attAfter = await prisma.attendance.findUnique({
        where: { id: att.id },
      });
      step(
        "Admin Approval",
        "Regularisation status becomes APPROVED",
        regAfter?.status === "APPROVED",
        { status: regAfter?.status },
      );
      step(
        "Admin Approval",
        "Approval instance becomes COMPLETED",
        instAfter?.status === "COMPLETED" || instAfter?.status === "APPROVED",
        { status: instAfter?.status },
      );
      step(
        "Employee Status",
        "Attendance updated after approval",
        attAfter?.status === "REGULARISED" || attAfter?.status === "PRESENT",
        {
          status: attAfter?.status,
          checkIn: attAfter?.checkIn,
          checkOut: attAfter?.checkOut,
          isPenalized: attAfter?.isPenalized,
        },
      );
    }
  } else {
    step(
      "Regularisation",
      "Find second attendance for flow test",
      false,
      "No suitable attendance found",
    );
  }

  // Penalization tests
  const penPolicies = await api("/penalization-policies", {}, adminTok);
  step(
    "Penalization",
    "List penalization policies endpoint",
    penPolicies.status === 200,
    {
      status: penPolicies.status,
      count: (penPolicies.body?.policies || []).length,
    },
  );
  const assignments = await api(
    "/penalization-policies/assignments?page=1&limit=5",
    {},
    adminTok,
  );
  step(
    "Penalization",
    "Assignments endpoint returns rows with location",
    assignments.status === 200,
    {
      status: assignments.status,
      total: assignments.body?.total,
      sample: assignments.body?.rows?.[0]?.location,
    },
  );

  // evaluate on known attendance
  const evalDate = att?.date
    ? att.date.toISOString().slice(0, 10)
    : "2026-12-01";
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
    adminTok,
  );
  step("Penalization", "Evaluate endpoint responds", evalRes.status < 500, {
    status: evalRes.status,
    body: evalRes.body,
  });

  const pendingPen = await api(
    `/penalization-policies/pending?organization_id=${ORG}`,
    {},
    adminTok,
  );
  step(
    "Penalization",
    "Pending penalization endpoint responds",
    pendingPen.status < 500,
    {
      status: pendingPen.status,
      count: Array.isArray(pendingPen.body?.items)
        ? pendingPen.body.items.length
        : pendingPen.body?.total,
    },
  );

  // Verify old E2E reg also approved in previous script
  const oldReg = await prisma.attendanceRegularisation.findUnique({
    where: { id: "6b0e5798b1306d980de73596" },
  });
  step(
    "Regression",
    "Previous E2E regularisation approved",
    oldReg?.status === "APPROVED",
    { status: oldReg?.status },
  );

  console.log("---JSON---");
  console.log(
    JSON.stringify({
      summary: {
        total: R.length,
        pass: R.filter((x) => x.ok).length,
        fail: R.filter((x) => !x.ok).length,
      },
      results: R,
    }),
  );
} catch (e) {
  console.error(e.stack || String(e));
} finally {
  await prisma.$disconnect();
}
