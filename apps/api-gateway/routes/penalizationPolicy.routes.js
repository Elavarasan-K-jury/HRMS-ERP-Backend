import { z, ZodError } from "zod";
import { penalizationPolicyClient } from "../grpc/penalization_policy.client.js";
import { resolveTrustedOrganization } from "../utils/organization_context.js";
import { requirePermission } from "../middlewares/require_permission.js";
import { prisma } from "@jury-hrms/db/client.js";

const VIEW_PERM = requirePermission("time_tracking.view", "attendance.view", "attendance.manage");
const MANAGE_PERM = requirePermission("time_tracking.manage", "attendance.manage", "attendance.edit");

async function resolveOrgId(c) {
  const orgCtx = await resolveTrustedOrganization(c);
  if (orgCtx.ok) return { ok: true, organizationId: orgCtx.organizationId };
  // fallback: admin with org in query/header but not in role assignment context edge-cases
  const raw = c.req.header("x-org-id") || c.req.header("organizationId") || c.req.header("organization_id") || c.req.query("organization_id") || c.get("organizationId") || "";
  const orgId = typeof raw === "string" ? raw.trim() : "";
  if (/^[0-9a-fA-F]{24}$/.test(orgId) && c.get("adminId")) return { ok: true, organizationId: orgId };
  return orgCtx;
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function mapGrpcError(e) {
  const msg = String(e?.message || "");
  const clean = msg.replace(/^\d+ [A-Z_]+: /, "");
  const biz = /^([A-Z_]{3,})(?:\[([^\]]*)\])?:\s*([\s\S]*)$/.exec(clean);
  const statusMap = {
    POLICY_NOT_ASSIGNABLE: 409,
    ASSIGNMENT_OVERLAP: 409,
    EMPLOYEE_NOT_FOUND: 404,
  };
  if (biz && statusMap[biz[1]]) {
    const employee_ids = (biz[2] || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      status: statusMap[biz[1]],
      body: {
        error: biz[3].trim() || clean,
        code: biz[1],
        ...(employee_ids.length ? { employee_ids } : {}),
      },
    };
  }
  if (
    msg.includes("ALREADY_EXISTS") ||
    msg.includes("already exists") ||
    msg.includes("overlaps")
  )
    return { status: 409, body: { error: clean } };
  if (msg.includes("NOT_FOUND") || msg.includes("not found"))
    return { status: 404, body: { error: clean } };
  if (msg.includes("INVALID_ARGUMENT") || msg.includes("Invalid "))
    return { status: 400, body: { error: clean } };
  return { status: 500, body: { error: clean || msg } };
}
function zodDetails(e) {
  return (e.issues || e.errors || []).map((i) => ({
    field: (i.path || []).join("."),
    message: i.message,
  }));
}
function grpcCall(method, payload) {
  return new Promise((resolve, reject) =>
    penalizationPolicyClient[method](payload, (err, resp) =>
      err ? reject(err) : resolve(resp),
    ),
  );
}
function toPolicy(resp) {
  const p = resp?.policy || resp;
  if (!p?.id) return null;
  let rules = {};
  try {
    rules = p.rules_json ? JSON.parse(p.rules_json) : {};
  } catch {
    rules = {};
  }
  return {
    id: p.id,
    organization_id: p.organization_id,
    name: p.name,
    description: p.description || "",
    status: p.status,
    is_default: !!p.is_default,
    effective_from: p.effective_from || "",
    deduction_mode: p.deduction_mode || "LOSS_OF_PAY",
    buffer_days: Number(p.buffer_days || 0),
    reasons: p.reasons || [],
    rules,
    is_active: p.is_active !== false,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
}
function toAssignment(a) {
  if (!a) return null;
  return {
    id: a.id,
    organization_id: a.organization_id,
    policy_id: a.policy_id,
    employee_id: a.employee_id,
    effective_from: a.effective_from || "",
    effective_to: a.effective_to || "",
    created_at: a.created_at,
    updated_at: a.updated_at,
  };
}
function formatDateOnly(d) {
  return d ? new Date(d).toISOString().slice(0, 10) : "";
}

const createSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional().default(""),
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).optional().default("DRAFT"),
  is_default: z.boolean().optional().default(false),
  effective_from: z
    .string()
    .regex(DATE_RE)
    .optional()
    .or(z.literal(""))
    .optional(),
  deduction_mode: z
    .enum(["LOSS_OF_PAY", "PAID_LEAVE"])
    .optional()
    .default("LOSS_OF_PAY"),
  buffer_days: z.coerce.number().int().min(0).max(365).optional().default(0),
  reasons: z.array(z.string()).optional().default([]),
  rules: z.record(z.string(), z.unknown()).optional().default({}),
  is_active: z.boolean().optional().default(true),
});
const updateSchema = createSchema;
const assignSchema = z.object({
  employee_ids: z.array(z.string().regex(/^[0-9a-fA-F]{24}$/)).min(1),
  effective_from: z.string().regex(DATE_RE),
  effective_to: z
    .string()
    .regex(DATE_RE)
    .optional()
    .or(z.literal(""))
    .optional(),
});

export default function registerPenalizationPolicyRoutes({ openapi }) {
  openapi(
    {
      method: "post",
      path: "/penalization-policies",
      tags: ["Penalization-Policy"],
      responses: { 201: { description: "Created" } },
    },
    MANAGE_PERM,
    async (c) => {
      let body;
      try {
        const orgCtx = await resolveOrgId(c);
        if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);
        const orgId = orgCtx.organizationId;
        body = createSchema.parse(await c.req.json());
        const resp = await grpcCall("CreatePenalizationPolicy", {
          organization_id: orgId,
          ...body,
          effective_from: body.effective_from || "",
          rules_json: JSON.stringify(body.rules || {}),
        });
        return c.json(
          { policy: toPolicy(resp), message: resp?.message, success: true },
          201,
        );
      } catch (e) {
        if (e instanceof ZodError) {
          console.error(
            "[penalization-policy-route] validation",
            JSON.stringify(zodDetails(e)),
            "body=",
            JSON.stringify(body || {}),
          );
          return c.json(
            { error: "Validation failed", details: zodDetails(e) },
            400,
          );
        }
        console.error("[penalization-policy-route] create", e);
        const m = mapGrpcError(e);
        return c.json(m.body, m.status);
      }
    },
  );

  openapi(
    {
      method: "get",
      path: "/penalization-policies",
      tags: ["Penalization-Policy"],
      responses: { 200: { description: "OK" } },
    },
    VIEW_PERM,
    async (c) => {
      console.log('[penalization-policies] GET hit', c.req.path, c.get('adminId'));
      try {
        const orgCtx = await resolveOrgId(c);
        if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);
        const orgId = orgCtx.organizationId;
        const resp = await grpcCall("ListPenalizationPolicies", {
          organization_id: orgId,
        });
        return c.json({
          policies: (resp?.policies || [])
            .map((p) => toPolicy({ policy: p }))
            .filter(Boolean),
          success: true,
        });
      } catch (e) {
        const m = mapGrpcError(e);
        return c.json(m.body, m.status);
      }
    },
  );

  // Allocation list for UI: merges employees with current effective assignment
  openapi(
    {
      method: "get",
      path: "/penalization-policies/assignments",
      tags: ["Penalization-Policy"],
      responses: { 200: { description: "OK" } },
    },
    VIEW_PERM,
    async (c) => {
      try {
        const orgCtx = await resolveOrgId(c);
        if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);
        const orgId = orgCtx.organizationId;
        const page = Math.max(1, parseInt(c.req.query("page") || "1", 10));
        const limit = Math.min(
          100,
          Math.max(1, parseInt(c.req.query("limit") || "10", 10)),
        );
        const search = (c.req.query("search") || "").trim();
        const departmentId = c.req.query("department_id") || undefined;
        const locationId = c.req.query("location_id") || undefined;
        const branchId = c.req.query("branch_id") || undefined;
        const policyId = c.req.query("policy_id") || undefined;

        const where = {
          organizationId: orgId,
          deletedAt: null,
          ...(search
            ? {
                OR: [
                  { firstName: { contains: search, mode: "insensitive" } },
                  { lastName: { contains: search, mode: "insensitive" } },
                  { fullName: { contains: search, mode: "insensitive" } },
                  { employeeCode: { contains: search, mode: "insensitive" } },
                  { email: { contains: search, mode: "insensitive" } },
                ],
              }
            : {}),
        };
        if (departmentId)
          where.departmentAssignments = {
            some: { departmentId, deletedAt: null },
          };
        if (locationId) where.locationId = locationId;
        if (branchId) where.branchId = branchId;
        if (policyId) {
          const now = new Date();
          const assigned = await prisma.penalizationPolicyAssignments.findMany({
            where: { organizationId: orgId, policyId, deletedAt: null, effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] },
            select: { employeeId: true },
          });
          where.id = { in: [...new Set(assigned.map(a => a.employeeId))] };
        }
        const [total, employees] = await Promise.all([
          prisma.organizationEmployees.count({ where }),
          prisma.organizationEmployees.findMany({
            where,
            skip: (page - 1) * limit,
            take: limit,
            orderBy: { createdAt: "desc" },
            include: {
              designation: true,
              location: true,
              branch: true,
              manager: true,
              organization: true,
              departmentAssignments: {
                where: { deletedAt: null },
                include: {
                  department: { include: { parent: true } },
                  reporting: true,
                },
              },
            },
          }),
        ]);
        const empIds = employees.map((e) => e.id);
        const [assignments, policies] = await Promise.all([
          prisma.penalizationPolicyAssignments.findMany({
            where: {
              organizationId: orgId,
              employeeId: { in: empIds },
              deletedAt: null,
            },
            include: { policy: true },
            orderBy: { effectiveFrom: "desc" },
          }),
          prisma.penalizationPolicies.findMany({
            where: { organizationId: orgId, deletedAt: null },
            select: { id: true, name: true, status: true, isDefault: true },
          }),
        ]);
        const now = new Date();
        const currentByEmp = new Map();
        for (const a of assignments) {
          if (currentByEmp.has(a.employeeId)) continue;
          const from = a.effectiveFrom ? new Date(a.effectiveFrom) : null;
          const to = a.effectiveTo ? new Date(a.effectiveTo) : null;
          if (from && from <= now && (!to || to >= now))
            currentByEmp.set(a.employeeId, a);
        }
        const rows = employees.map((emp) => {
          const dept = emp.departmentAssignments?.[0]?.department;
          const deptName = dept?.name || "";
          const subDeptName = dept?.parent?.name || "";
          const assignment = currentByEmp.get(emp.id);
          const loc = emp.location;
          const locName = String(loc?.name || "").trim();
          const locCity = String(loc?.city || "").trim();
          const locationLabel =
            locName && locCity && locName.toLowerCase() !== locCity.toLowerCase()
              ? `${locName}, ${locCity}`
              : locName || locCity || (loc?.isHeadquarters ? "Headquarters" : "");
          return {
            employee_id: emp.id,
            employee_name:
              emp.fullName ||
              [emp.firstName, emp.lastName].filter(Boolean).join(" "),
            employee_number: emp.employeeCode || "",
            designation: emp.designation?.name || "",
            department:
              subDeptName && subDeptName !== deptName
                ? `${deptName} / ${subDeptName}`
                : deptName,
            location: locationLabel,
            location_id: emp.locationId || loc?.id || "",
            business_unit: emp.organization?.name || "",
            reporting_to: emp.manager?.fullName || "",
            policy_id: assignment?.policyId || "",
            policy_name: assignment?.policy?.name || "",
            effective_from: assignment?.effectiveFrom
              ? formatDateOnly(assignment.effectiveFrom)
              : "",
            effective_to: assignment?.effectiveTo
              ? formatDateOnly(assignment.effectiveTo)
              : "",
          };
        });
        return c.json({
          rows,
          total,
          page,
          limit,
          total_pages: Math.max(1, Math.ceil(total / limit)),
          policies,
          success: true,
        });
      } catch (e) {
        const m = mapGrpcError(e);
        return c.json(m.body, m.status);
      }
    },
  );

  openapi(
    {
      method: "get",
      path: "/penalization-policies/:id",
      tags: ["Penalization-Policy"],
      responses: { 200: { description: "OK" } },
    },
    VIEW_PERM,
    async (c) => {
      try {
        const orgCtx = await resolveOrgId(c);
        if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);
        const orgId = orgCtx.organizationId;
        const resp = await grpcCall("GetPenalizationPolicy", {
          organization_id: orgId,
          policy_id: c.req.param("id"),
        });
        return c.json({ policy: toPolicy(resp), success: true });
      } catch (e) {
        const m = mapGrpcError(e);
        return c.json(m.body, m.status);
      }
    },
  );

  openapi(
    {
      method: "put",
      path: "/penalization-policies/:id",
      tags: ["Penalization-Policy"],
      responses: { 200: { description: "OK" } },
    },
    MANAGE_PERM,
    async (c) => {
      try {
        const orgCtx = await resolveOrgId(c);
        if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);
        const orgId = orgCtx.organizationId;
        const body = updateSchema.parse(await c.req.json());
        const resp = await grpcCall("UpdatePenalizationPolicy", {
          organization_id: orgId,
          policy_id: c.req.param("id"),
          ...body,
          effective_from: body.effective_from || "",
          rules_json: JSON.stringify(body.rules || {}),
        });
        return c.json({
          policy: toPolicy(resp),
          message: resp?.message,
          success: true,
        });
      } catch (e) {
        if (e instanceof ZodError)
          return c.json(
            { error: "Validation failed", details: zodDetails(e) },
            400,
          );
        const m = mapGrpcError(e);
        return c.json(m.body, m.status);
      }
    },
  );

  openapi(
    {
      method: "delete",
      path: "/penalization-policies/:id",
      tags: ["Penalization-Policy"],
      responses: { 200: { description: "OK" } },
    },
    MANAGE_PERM,
    async (c) => {
      try {
        const orgCtx = await resolveOrgId(c);
        if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);
        const orgId = orgCtx.organizationId;
        const resp = await grpcCall("ArchivePenalizationPolicy", {
          organization_id: orgId,
          policy_id: c.req.param("id"),
        });
        return c.json({
          policy: toPolicy(resp),
          message: resp?.message,
          success: true,
        });
      } catch (e) {
        const m = mapGrpcError(e);
        return c.json(m.body, m.status);
      }
    },
  );

  openapi(
    {
      method: "post",
      path: "/penalization-policies/:id/assignments/bulk",
      tags: ["Penalization-Policy"],
      responses: { 200: { description: "OK" } },
    },
    MANAGE_PERM,
    async (c) => {
      try {
        const orgCtx = await resolveOrgId(c);
        if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);
        const orgId = orgCtx.organizationId;
        const body = assignSchema.parse(await c.req.json());
        const resp = await grpcCall("BulkAssignPenalizationPolicy", {
          organization_id: orgId,
          policy_id: c.req.param("id"),
          employee_ids: body.employee_ids,
          effective_from: body.effective_from,
          effective_to: body.effective_to || "",
        });
        return c.json({
          assigned_count: resp?.assigned_count || 0,
          message: resp?.message,
          success: true,
        });
      } catch (e) {
        if (e instanceof ZodError)
          return c.json(
            { error: "Validation failed", details: zodDetails(e) },
            400,
          );
        const m = mapGrpcError(e);
        return c.json(m.body, m.status);
      }
    },
  );

  openapi(
    {
      method: "post",
      path: "/penalization-policies/evaluate",
      tags: ["Penalization-Policy"],
      responses: { 200: { description: "OK" } },
    },
    MANAGE_PERM,
    async (c) => {
      try {
        const orgCtx = await resolveOrgId(c);
        if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);
        const orgId = orgCtx.organizationId;
        const body = await c.req.json().catch(() => ({}));
        const resp = await grpcCall("EvaluatePenalization", {
          organization_id: orgId,
          employee_id: body.employee_id || "",
          month: body.month || "",
        });
        return c.json({
          evaluated: resp?.evaluated || 0,
          penalized: resp?.penalized || 0,
          message: resp?.message,
          success: !!resp?.success,
        });
      } catch (e) {
        const m = mapGrpcError(e);
        return c.json(m.body, m.status);
      }
    },
  );
}
