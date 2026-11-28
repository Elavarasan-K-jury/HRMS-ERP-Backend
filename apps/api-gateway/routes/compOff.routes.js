import { compOffClient } from "../grpc/comp_off.client.js";
import { prisma } from "@jury-hrms/db/client.js";
import { resolveTrustedOrganization } from "../utils/organization_context.js";

function grpcToHttpStatus(code) {
  switch (code) {
    case 3: return 400; case 5: return 404; case 6: return 409; case 7: return 403; case 9: return 412; case 16: return 401; default: return 500;
  }
}

async function resolveOrgId(c) {
  let organizationId = c.get("organizationId");
  if (organizationId) return organizationId;
  const employeeId = c.get("employeeId");
  if (!employeeId) {
    if (c.get("adminId")) {
      const ctx = await resolveTrustedOrganization(c);
      return ctx.ok ? ctx.organizationId : null;
    }
    return null;
  }
  const emp = await prisma.organizationEmployees.findFirst({ where: { id: employeeId }, select: { organizationId: true } });
  return emp?.organizationId || null;
}

export default function registerCompOffRoutes({ openapi }) {
  openapi({
    method: "post", path: "/comp-off/requests", tags: ["Comp Off"], summary: "Create comp off request",
    requestBody: { content: { "application/json": { schema: { type: "object", required: ["worked_date", "reason"], properties: {
      worked_date: { type: "string" }, requested_date: { type: "string" }, days: { type: "number" }, reason: { type: "string" }
    }}}}}
  }, async (c) => {
    try {
      const body = await c.req.json();
      const employeeId = c.get("employeeId");
      const organizationId = await resolveOrgId(c);
      if (!organizationId) return c.json({ error: "Could not resolve organization" }, 400);
      const result = await new Promise((resolve, reject) => compOffClient.CreateCompOff({
        organization_id: organizationId,
        employee_id: body.employee_id || employeeId,
        worked_date: body.worked_date || "",
        requested_date: body.requested_date || "",
        days: Number(body.days || 1),
        reason: body.reason || "",
      }, (err, resp) => err ? reject(err) : resolve(resp)));
      return c.json({ success: true, compOff: result.comp_off, message: result.message });
    } catch (error) {
      return c.json({ error: error.details || error.message || "Failed to create comp off request" }, grpcToHttpStatus(error.code));
    }
  });

  openapi({ method: "get", path: "/comp-off/requests", tags: ["Comp Off"], summary: "List comp off requests" }, async (c) => {
    try {
      const q = c.req.query();
      const organizationId = await resolveOrgId(c);
      const employeeId = c.get("employeeId");
      const targetEmployeeId = q.employee_id || employeeId || "";
      const result = await new Promise((resolve, reject) => compOffClient.ListCompOffs({
        organization_id: organizationId || q.organization_id || "",
        employee_id: targetEmployeeId,
        status: q.status || "",
      }, (err, resp) => err ? reject(err) : resolve(resp)));
      return c.json({ success: true, compOffs: result.comp_offs || [], total: result.total || 0 });
    } catch (error) {
      return c.json({ error: error.details || error.message || "Failed to list comp off requests" }, grpcToHttpStatus(error.code));
    }
  });

  openapi({ method: "get", path: "/comp-off/balance", tags: ["Comp Off"], summary: "Get comp off balance" }, async (c) => {
    try {
      const q = c.req.query();
      const organizationId = await resolveOrgId(c);
      const employeeId = q.employee_id || c.get("employeeId");
      const result = await new Promise((resolve, reject) => compOffClient.GetCompOffBalance({
        organization_id: organizationId || q.organization_id || "",
        employee_id: employeeId || "",
      }, (err, resp) => err ? reject(err) : resolve(resp)));
      return c.json({ success: true, ...result });
    } catch (error) {
      return c.json({ error: error.details || error.message || "Failed to get comp off balance" }, grpcToHttpStatus(error.code));
    }
  });
}
