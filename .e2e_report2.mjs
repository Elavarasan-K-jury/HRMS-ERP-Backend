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
async function api(path, opts = {}, tok, extraHeaders = {}) {
  const res = await fetch(GATEWAY + path, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      Origin: "http://localhost:3030",
      ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
      ...extraHeaders,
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
  if (!ok) console.log("  ", JSON.stringify(details).slice(0, 300));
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
  const admH = { "x-org-id": ORG };

  const reg2 = await prisma.attendanceRegularisation.findFirst({
    where: { employeeId: EMP, organizationId: ORG, note: "E2E flow 2" },
    orderBy: { createdAt: "desc" },
  });
  if (reg2) {
    await new Promise((r) => setTimeout(r, 1200));
    const regDb = await prisma.attendanceRegularisation.findUnique({
      where: { id: reg2.id },
    });
    const inst = await prisma.approvalInstance.findFirst({
      where: { entityId: reg2.id },
    });
    step(
      "Regularisation",
      "Approval instance created and linked (async)",
      !!inst && regDb?.approvalInstanceId === inst?.id,
      {
        regApproval: regDb?.approvalInstanceId,
        instId: inst?.id,
        status: inst?.status,
      },
    );
    if (inst) {
      const lvl = await prisma.approvalFlowLevels.findFirst({
        where: { flowId: inst.flowId, level: inst.currentLevel },
        include: { approvers: true },
      });
      const approverId = lvl?.approvers?.[0]?.userId;
      step(
        "Regularisation",
        "Approver resolved from approval flow",
        !!approverId,
        { approverId },
      );
      if (approverId) {
        const approve = await api(
          `/approval/instances/${inst.id}/approve`,
          {
            method: "POST",
            body: JSON.stringify({
              approver_id: approverId,
              remarks: "E2E approve 2",
            }),
          },
          adminTok,
        );
        step(
          "Admin Approval",
          "Admin can approve regularisation",
          approve.status === 200,
          { status: approve.status, body: approve.body },
        );
        await new Promise((r) => setTimeout(r, 1500));
        const regAfter = await prisma.attendanceRegularisation.findUnique({
          where: { id: reg2.id },
        });
        const instAfter = await prisma.approvalInstance.findUnique({
          where: { id: inst.id },
        });
        const attAfter = await prisma.attendance.findUnique({
          where: { id: reg2.attendanceId },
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
          ["COMPLETED", "APPROVED"].includes(instAfter?.status),
          { status: instAfter?.status },
        );
        step(
          "Employee Status",
          "Attendance updated after approval",
          ["REGULARISED", "PRESENT"].includes(attAfter?.status),
          {
            status: attAfter?.status,
            isPenalized: attAfter?.isPenalized,
            checkIn: attAfter?.checkIn,
            checkOut: attAfter?.checkOut,
          },
        );
      }
    }
  }

  const penPolicies = await api("/penalization-policies", {}, adminTok, admH);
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
    admH,
  );
  step(
    "Penalization",
    "Assignments endpoint returns rows with location",
    assignments.status === 200,
    {
      status: assignments.status,
      total: assignments.body?.total,
      sampleLocation: assignments.body?.rows?.[0]?.location,
    },
  );

  const targetDate = reg2?.date
    ? reg2.date.toISOString().slice(0, 10)
    : "2026-11-30";
  const evalRes = await api(
    "/penalization-policies/evaluate",
    {
      method: "POST",
      body: JSON.stringify({
        organization_id: ORG,
        employee_id: EMP,
        date: targetDate,
      }),
    },
    adminTok,
    admH,
  );
  step("Penalization", "Evaluate endpoint responds", evalRes.status < 500, {
    status: evalRes.status,
    body: evalRes.body,
  });
  const pendingPen = await api(
    `/penalization-policies/pending?organization_id=${ORG}`,
    {},
    adminTok,
    admH,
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

  console.log("---JSON---");
  console.log(JSON.stringify(R));
} catch (e) {
  console.error(e.stack || String(e));
} finally {
  await prisma.$disconnect();
}
