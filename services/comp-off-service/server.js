import { grpc, loadProto } from "@jury-hrms/proto";
import { prisma, checkDbConnection } from "@jury-hrms/db/client.js";
import { subscribe } from "@jury-hrms/redis";
import dotenv from "dotenv";
dotenv.config();

const PORT = Number(process.env.COMP_OFF_SERVICE_PORT || 5085);
const proto = loadProto("comp_off");

function parseDate(d) {
  if (!d) return null;
  const t = new Date(d);
  return isNaN(t) ? null : t;
}
function dayKey(d) {
  const dt = new Date(d);
  if (isNaN(dt)) return "";
  return dt.toISOString().slice(0, 10);
}
function mapCompOff(r) {
  return {
    id: r.id,
    organization_id: r.organizationId,
    employee_id: r.employeeId,
    worked_date: r.workedDate ? dayKey(r.workedDate) : "",
    requested_date: r.requestedDate ? dayKey(r.requestedDate) : "",
    days: Number(r.days || 1),
    reason: r.reason || "",
    status: r.status || "PENDING",
    approval_instance_id: r.approvalInstanceId || "",
    expires_at: r.expiresAt ? r.expiresAt.toISOString() : "",
    created_at: r.createdAt ? r.createdAt.toISOString() : "",
    updated_at: r.updatedAt ? r.updatedAt.toISOString() : "",
  };
}

function notDeleted() {
  return { OR: [{ deletedAt: null }, { deletedAt: { isSet: false } }] };
}
const impl = {
  CreateCompOff: async (call, cb) => {
    try {
      const { organization_id, employee_id, worked_date, requested_date, days, reason } = call.request;
      if (!organization_id || !employee_id) return cb({ code: grpc.status.INVALID_ARGUMENT, message: "organization_id and employee_id required" });
      if (!worked_date) return cb({ code: grpc.status.INVALID_ARGUMENT, message: "worked_date is required" });
      if (!reason || !String(reason).trim()) return cb({ code: grpc.status.INVALID_ARGUMENT, message: "reason is required" });
      const worked = parseDate(worked_date);
      if (!worked) return cb({ code: grpc.status.INVALID_ARGUMENT, message: "Invalid worked_date" });
      const reqDate = requested_date ? parseDate(requested_date) : null;
      const amt = Number(days) > 0 ? Number(days) : 1;

      const existing = await prisma.compOffRequest.findFirst({
        where: { organizationId: organization_id, employeeId: employee_id, workedDate: worked, ...notDeleted(), status: { in: ["PENDING", "APPROVED"] } },
      });
      if (existing) return cb({ code: grpc.status.ALREADY_EXISTS, message: "A comp off request already exists for this worked date" });

      const created = await prisma.compOffRequest.create({
        data: {
          organizationId: organization_id,
          employeeId: employee_id,
          workedDate: worked,
          requestedDate: reqDate,
          days: amt,
          reason: String(reason).trim(),
          status: "PENDING",
          createdBy: employee_id,
        },
      });

      // Start approval flow
      try {
        const approvalProto = loadProto("approval");
        const approvalAddr = process.env.APPROVAL_SERVICE_ADDR || "localhost:50055";
        const approvalClient = new approvalProto.ApprovalInstanceService(approvalAddr, grpc.credentials.createInsecure());
        const startReq = { organization_id, entity_id: created.id, entity_type: "COMP_OFF", employee_id };
        approvalClient.StartApproval(startReq, async (err, resp) => {
          if (err) { console.error("[comp-off-service] StartApproval failed:", err.message); return; }
          if (resp?.approval?.id) {
            await prisma.compOffRequest.update({ where: { id: created.id }, data: { approvalInstanceId: resp.approval.id } }).catch(() => {});
          }
        });
      } catch (e) {
        console.error("[comp-off-service] approval start error", e.message);
      }

      cb(null, { success: true, message: "Comp off request submitted", comp_off: mapCompOff(created) });
    } catch (e) {
      console.error("[comp-off-service] CreateCompOff", e);
      cb({ code: grpc.status.INTERNAL, message: e.message });
    }
  },

  GetCompOff: async (call, cb) => {
    try {
      const { comp_off_id } = call.request;
      if (!comp_off_id) return cb({ code: grpc.status.INVALID_ARGUMENT, message: "comp_off_id required" });
      const row = await prisma.compOffRequest.findFirst({ where: { id: comp_off_id, ...notDeleted() } });
      if (!row) return cb({ code: grpc.status.NOT_FOUND, message: "Comp off request not found" });
      cb(null, { success: true, comp_off: mapCompOff(row) });
    } catch (e) { cb({ code: grpc.status.INTERNAL, message: e.message }); }
  },

  ListCompOffs: async (call, cb) => {
    try {
      const { organization_id, employee_id, status } = call.request;
      const where = { ...notDeleted() };
      if (organization_id) where.organizationId = organization_id;
      if (employee_id) where.employeeId = employee_id;
      if (status) where.status = status;
      const [rows, total] = await Promise.all([
        prisma.compOffRequest.findMany({ where, orderBy: { createdAt: "desc" }, take: 100 }),
        prisma.compOffRequest.count({ where }),
      ]);
      cb(null, { success: true, comp_offs: rows.map(mapCompOff), total });
    } catch (e) { cb({ code: grpc.status.INTERNAL, message: e.message }); }
  },

  GetCompOffBalance: async (call, cb) => {
    try {
      const { organization_id, employee_id } = call.request;
      if (!organization_id || !employee_id) return cb({ code: grpc.status.INVALID_ARGUMENT, message: "organization_id and employee_id required" });
      const rows = await prisma.compOffRequest.findMany({ where: { organizationId: organization_id, employeeId: employee_id, ...notDeleted() } });
      let pending = 0, approved = 0, consumed = 0;
      const now = new Date();
      for (const r of rows) {
        const days = Number(r.days || 1);
        if (r.status === "PENDING") pending += days;
        else if (r.status === "APPROVED") {
          if (r.expiresAt && new Date(r.expiresAt) < now) continue;
          approved += days;
        } else if (r.status === "CONSUMED") consumed += days;
      }
      cb(null, { success: true, available: Math.max(0, approved - consumed), pending, approved, consumed });
    } catch (e) { cb({ code: grpc.status.INTERNAL, message: e.message }); }
  },

};

async function subscribeToApprovalEvents() {
  await subscribe("approval.instance.completed", async (event) => {
    try {
      if (event.entityType !== "COMP_OFF") return;
      const row = await prisma.compOffRequest.findFirst({ where: { id: event.entityId, ...notDeleted() } });
      if (!row) return;
      if (event.finalStatus === "COMPLETED") {
        const expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + 30);
        await prisma.compOffRequest.update({ where: { id: row.id }, data: { status: "APPROVED", expiresAt } });
      } else if (event.finalStatus === "REJECTED") {
        await prisma.compOffRequest.update({ where: { id: row.id }, data: { status: "REJECTED" } });
      }
    } catch (err) { console.error("[comp-off-service] approval event error", err.message); }
  });
  console.log("[comp-off-service] Subscribed to approval.instance.completed");
}

async function main() {
  await checkDbConnection("comp-off-service");
  await subscribeToApprovalEvents().catch((e) => console.error("[comp-off-service] subscribe failed", e.message));
  const server = new grpc.Server();
  server.addService(proto.CompOffService.service, impl);
  await new Promise((resolve, reject) => server.bindAsync(`0.0.0.0:${PORT}`, grpc.ServerCredentials.createInsecure(), (err) => err ? reject(err) : resolve()));
  console.log(`[comp-off-service] gRPC running on :${PORT}`);
}
main().catch((e) => { console.error("[comp-off-service] fatal", e); process.exit(1); });
