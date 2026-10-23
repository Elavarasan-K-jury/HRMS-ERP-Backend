import { z, ZodError } from 'zod';
import { timeTrackingPolicyClient } from '../grpc/time_tracking_policy.client.js';
import { resolveTrustedOrganization } from '../utils/organization_context.js';
import { requirePermission } from '../middlewares/require_permission.js';
import { prisma } from '@jury-hrms/db/client.js';

// RBAC (Phase 1.1): mutations require time_tracking.manage, reads require
// time_tracking.view (convention: feature.view / feature.manage).
const VIEW_PERM = requirePermission('time_tracking.view');
const MANAGE_PERM = requirePermission('time_tracking.manage');

// Phase 3C — Employee Portal READ access to the resolver ONLY.
// Employee-scope tokens may resolve EXACTLY their own employee_id (the
// organization is derived server-side from the trusted employee record by
// resolveTrustedOrganization — never from client input). Admin requests keep
// the full time_tracking.view RBAC check. Every mutation route still uses
// MANAGE_PERM behind authAdmin, so the portal can never assign/change.
const resolveViewGuard = async (c, next) => {
  if (c.get('tokenScope') === 'employee') {
    const employeeId = c.get('employeeId');
    const requested = c.req.query('employee_id');
    if (!employeeId || !requested || requested !== employeeId) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    return await next();
  }
  return VIEW_PERM(c, next);
};

// ============================================================================
// Phase 1 — Time Tracking Policy routes (foundation only).
//   POST   /time-tracking-policies                 create policy
//   GET    /time-tracking-policies                 list policies (org)
//   GET    /time-tracking-policies/resolve         resolve policy for employee+date
//   GET    /time-tracking-policies/:id             get policy
//   PUT    /time-tracking-policies/:id             update policy (full replace)
//   DELETE /time-tracking-policies/:id             archive (soft delete)
//   POST   /time-tracking-policies/:id/assignments assign employee (effective-dated)
//   GET    /time-tracking-policies/:id/assignments list assignments for policy
//
// Phase 3 — employee assignment / allocation.
//   GET    /time-tracking-policies/employee-counts  policyId -> current explicit count
//   GET    /time-tracking-policies/assignments      org-wide allocation list (paginated)
//   POST   /time-tracking-policies/:id/assignments/bulk  atomic bulk assign
//   GET    /time-tracking-policies/:id/assignments  + paginated/enriched employees page
//
// Organization context ALWAYS via resolveTrustedOrganization (never body/
// x-org-id). Section payloads are structurally checked here and deeply
// validated by the attendance-service (single strict contract).
//
// Phase 3 composition note: read-side enrichment (employee directory fields,
// counts, allocation merge) is composed here with direct Prisma — the same
// precedent as GET /employees hydration and GET /holiday-policies/
// employee-counts. Only bulk assignment needed a new gRPC RPC (atomicity is
// only possible inside one service-side transaction).
// ============================================================================

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

// Phase 3 stable business errors: the attendance-service throws messages of
// the form `CODE[employeeId,employeeId]: Human sentence`. The gateway maps
// CODE -> HTTP status and surfaces { error, code, employee_ids } so clients
// can identify the conflicting employee (bulk) without string parsing.
const BUSINESS_ERROR_STATUS = {
    POLICY_NOT_ASSIGNABLE: 409,
    ASSIGNMENT_OVERLAP: 409,
    EMPLOYEE_NOT_FOUND: 404,
    ORGANIZATION_ACCESS_DENIED: 403,
};

function mapGrpcError(e) {
    const msg = String(e?.message || '');
    const clean = msg.replace(/^\d+ [A-Z_]+: /, '');
    const biz = /^([A-Z_]{3,})(?:\[([^\]]*)\])?:\s*([\s\S]*)$/.exec(clean);
    if (biz && BUSINESS_ERROR_STATUS[biz[1]]) {
        const employee_ids = (biz[2] || '').split(',').map(s => s.trim()).filter(Boolean);
        return {
            status: BUSINESS_ERROR_STATUS[biz[1]],
            error: biz[3].trim() || clean,
            code: biz[1],
            ...(employee_ids.length ? { employee_ids } : {}),
        };
    }
    if (msg.includes('ALREADY_EXISTS') || msg.includes('already exists') || msg.includes('overlaps')) return { status: 409, error: clean };
    if (msg.includes('NOT_FOUND') || msg.includes('not found')) return { status: 404, error: clean };
    if (msg.includes('INVALID_ARGUMENT') || msg.includes('Invalid ')) return { status: 400, error: clean };
    if (msg.includes('PERMISSION_DENIED')) return { status: 403, error: clean };
    return { status: 500, error: clean || msg };
}

/** Spread code/employee_ids into the JSON body without leaking `status`. */
function grpcErrorJson(e) {
    const { status, error, ...extra } = mapGrpcError(e);
    return { status, body: { error, ...extra } };
}

function zodDetails(e) {
    const issues = e.issues || e.errors || [];
    return issues.map(i => ({ field: (i.path || []).join('.'), message: i.message }));
}

function grpcCall(method, payload) {
    return new Promise((resolve, reject) => {
        timeTrackingPolicyClient[method](payload, (err, resp) => (err ? reject(err) : resolve(resp)));
    });
}

/** Section object -> JSON string ('' when absent; deep-validated by service). */
function sectionJson(value) {
    return value === undefined || value === null ? '' : JSON.stringify(value);
}

const sectionSchema = z
    .record(z.string(), z.unknown())
    .refine(v => !Array.isArray(v) && typeof v === 'object', 'section must be a JSON object');

// Section-by-section persistence (wizard Save & Continue): the path names
// the section, the body IS that section object.
const SECTION_NAMES = ['capture', 'regularisation', 'remote', 'web', 'approval'];
const sectionPathParamSchema = z.enum(SECTION_NAMES);

const SOURCES = ['BIO_METRIC', 'WEB', 'REMOTE'];

const createPolicySchema = z
    .object({
        name: z.string().trim().min(1, 'name is required').max(200, 'name must be at most 200 characters'),
        description: z.string().max(1000).optional(),
        status: z.enum(['DRAFT', 'ACTIVE']).optional(),
        is_default: z.boolean().optional().default(false),
        sources: z.array(z.enum(SOURCES)).min(1, 'at least one source is required'),
        capture: sectionSchema.optional(),
        regularisation: sectionSchema.optional(),
        remote: sectionSchema.optional(),
        web: sectionSchema.optional(),
        approval: sectionSchema.optional(),
    })
    .strict();

const updatePolicySchema = z
    .object({
        name: z.string().trim().min(1, 'name is required').max(200, 'name must be at most 200 characters'),
        description: z.string().max(1000).optional(),
        status: z.enum(['DRAFT', 'ACTIVE']).optional(),
        is_default: z.boolean(),
        sources: z.array(z.enum(SOURCES)).min(1, 'at least one source is required').optional(),
        capture: sectionSchema.optional(),
        regularisation: sectionSchema.optional(),
        remote: sectionSchema.optional(),
        web: sectionSchema.optional(),
        approval: sectionSchema.optional(),
    })
    .strict();

const assignSchema = z
    .object({
        employee_id: z.string().min(1, 'employee_id is required'),
        effective_from: z.string().regex(DATE_RE, 'effective_from must be YYYY-MM-DD'),
        effective_to: z.string().regex(DATE_RE, 'effective_to must be YYYY-MM-DD').optional(),
    })
    .strict();

const resolveQuerySchema = z.object({
    employee_id: z.string().min(1, 'employee_id is required'),
    date: z.string().regex(DATE_RE, 'date must be YYYY-MM-DD').optional(),
});

/* ========================================================================
 * Phase 3 — assignment / allocation composition helpers
 * ====================================================================== */

/** Today at local midnight (same date-only convention as the service). */
function todayDateOnly() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
}

/** Date -> "YYYY-MM-DD" (local; never toISOString — local-midnight safe). */
function dateOnlyStr(date) {
    const pad = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Current-window predicate shared by counts + allocation (locked rule 3). */
function currentWindowWhere(today) {
    return {
        deletedAt: null,
        effectiveFrom: { lte: today },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }],
    };
}

/** Employee search across name / number / email (mirrors GET /employees). */
function employeeSearchOr(search) {
    return [
        { fullName: { contains: search, mode: 'insensitive' } },
        { employeeCode: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
    ];
}

/** Display-field hydration for allocation tables (one shared mapper). */
const EMPLOYEE_INCLUDE = {
    designation: { include: { department: true } },
    location: true,
    branch: true,
    manager: true,
    departmentAssignments: {
        where: { deletedAt: null },
        orderBy: { startDate: 'desc' },
        include: { department: true },
    },
};

function ttpEmployeeFields(emp) {
    const dept = emp.departmentAssignments?.[0] || null;
    return {
        employee_id: emp.id,
        employee_number: emp.employeeCode || '',
        employee_name: emp.fullName || '',
        department: dept?.department?.name || emp.designation?.department?.name || '',
        job_title: emp.designation?.name || '',
        reporting_to: emp.manager?.fullName || '',
        // Canonical location chain (same order as employee-service
        // buildLocationLabel): many Locations rows have name/formattedAddress
        // null with only city/state/country set — without that fallback the
        // column rendered empty ("—").
        location: emp.location
            ? (emp.location.formattedAddress
                || emp.location.name
                || [emp.location.city, emp.location.state, emp.location.country].filter(Boolean).join(', ')
                || '')
            : '',
        business_unit: emp.branch?.name || '',
    };
}

/** Display-only window status for an assignment row (date-string compare). */
function assignmentStatusOf(fromStr, toStr) {
    const today = dateOnlyStr(todayDateOnly());
    if (!fromStr || fromStr > today) return 'Upcoming';
    if (toStr && toStr < today) return 'Expired';
    return 'Current';
}

/**
 * Expand department ids with their sub-departments (same semantics as
 * GET /employees department_id filtering), scoped to THIS organization.
 */
async function expandDepartmentIds(organizationId, rootIds) {
    const depts = await prisma.organizationDepartments.findMany({
        where: { organizationId, deletedAt: null },
        select: { id: true, parentId: true },
    });
    const childrenByParent = new Map();
    for (const d of depts) {
        if (!d.parentId) continue;
        if (!childrenByParent.has(d.parentId)) childrenByParent.set(d.parentId, []);
        childrenByParent.get(d.parentId).push(d.id);
    }
    const out = new Set();
    const stack = [...rootIds];
    while (stack.length) {
        const id = stack.pop();
        if (!id || out.has(id) || !OBJECT_ID_RE.test(id)) continue;
        out.add(id);
        for (const child of childrenByParent.get(id) || []) stack.push(child);
    }
    return [...out];
}

/** Comma-separated query list -> validated ObjectId list. */
function idList(value) {
    return String(value || '')
        .split(',')
        .map(s => s.trim())
        .filter(id => OBJECT_ID_RE.test(id));
}

/** Bulk assignment body (atomic all-or-nothing, locked rule 9). */
const bulkAssignSchema = z
    .object({
        employee_ids: z.array(z.string().min(1)).min(1, 'employee_ids: at least one employee is required'),
        effective_from: z.string().regex(DATE_RE, 'effective_from must be YYYY-MM-DD'),
        effective_to: z.string().regex(DATE_RE, 'effective_to must be YYYY-MM-DD').nullable().optional(),
    })
    .strict();

/** Upgraded GET /:id/assignments query (enriched page; legacy = no params). */
const policyAssignmentsQuerySchema = z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    search: z.string().max(200).optional(),
    // Employees tab default = CURRENT explicit assignments only (locked rule 4).
    current_only: z.enum(['true', 'false']).optional().default('true'),
});

export default function registerTimeTrackingPolicyRoutes({ openapi }) {
    // POST /time-tracking-policies
    openapi(
        {
            method: 'post',
            path: '/time-tracking-policies',
            tags: ['Time Tracking Policy'],
            summary: 'Create a time tracking policy (Phase 1 foundation)',
            middleware: MANAGE_PERM,
            requestBody: { content: { 'application/json': { schema: createPolicySchema } } },
            responses: {
                201: { description: 'Created' },
                400: { description: 'Validation error' },
                409: { description: 'Duplicate default policy' },
            },
        },
        async (c) => {
            try {
                const body = createPolicySchema.parse(await c.req.json());
                const orgCtx = await resolveTrustedOrganization(c);
                if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);

                const res = await grpcCall('CreateTimeTrackingPolicy', {
                    organization_id: orgCtx.organizationId,
                    name: body.name,
                    description: body.description ?? '',
                    status: body.status ?? '',
                    is_default: body.is_default,
                    sources: body.sources,
                    capture_json: sectionJson(body.capture),
                    regularisation_json: sectionJson(body.regularisation),
                    remote_json: sectionJson(body.remote),
                    web_json: sectionJson(body.web),
                    approval_json: sectionJson(body.approval),
                });
                return c.json(res, 201);
            } catch (e) {
                if (e instanceof ZodError) return c.json({ error: 'Validation failed', details: zodDetails(e) }, 400);
                const r = grpcErrorJson(e);
                return c.json(r.body, r.status);
            }
        }
    );

    // GET /time-tracking-policies
    openapi(
        {
            method: 'get',
            path: '/time-tracking-policies',
            tags: ['Time Tracking Policy'],
            summary: 'List time tracking policies for the organization',
            middleware: VIEW_PERM,
            responses: { 200: { description: 'List' }, 400: { description: 'Missing organization context' } },
        },
        async (c) => {
            try {
                const orgCtx = await resolveTrustedOrganization(c);
                if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);

                const res = await grpcCall('ListTimeTrackingPolicies', {
                    organization_id: orgCtx.organizationId,
                });
                return c.json(res, 200);
            } catch (e) {
                const r = grpcErrorJson(e);
                return c.json(r.body, r.status);
            }
        }
    );

    // GET /time-tracking-policies/resolve  (registered BEFORE /:id)
    openapi(
        {
            method: 'get',
            path: '/time-tracking-policies/resolve',
            tags: ['Time Tracking Policy'],
            summary: 'Resolve the time tracking policy for an employee on a date',
            middleware: resolveViewGuard,
            responses: { 200: { description: 'Resolution result' }, 404: { description: 'Employee not found' } },
        },
        async (c) => {
            try {
                const q = resolveQuerySchema.parse({
                    employee_id: c.req.query('employee_id') || '',
                    date: c.req.query('date') || undefined,
                });
                const orgCtx = await resolveTrustedOrganization(c);
                if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);

                const res = await grpcCall('ResolveTimeTrackingPolicy', {
                    organization_id: orgCtx.organizationId,
                    employee_id: q.employee_id,
                    date: q.date ?? '',
                });
                return c.json(res, 200);
            } catch (e) {
                if (e instanceof ZodError) return c.json({ error: 'Validation failed', details: zodDetails(e) }, 400);
                const r = grpcErrorJson(e);
                return c.json(r.body, r.status);
            }
        }
    );

    // GET /time-tracking-policies/employee-counts  (registered BEFORE /:id)
    // Holiday-policy employee-count pattern: ONE request returns the whole
    // policyId -> count map (replaces the policy list's N+1 requests).
    // Locked rule 3 semantics: COUNT(DISTINCT employeeId) over CURRENT,
    // EXPLICIT, NON-DELETED assignments only — expired/future/deleted rows
    // excluded, organization-default fallback employees NOT counted (they
    // have no assignment row), inactive employees still counted.
    openapi(
        {
            method: 'get',
            path: '/time-tracking-policies/employee-counts',
            tags: ['Time Tracking Policy'],
            summary: 'Current explicit employee counts per time tracking policy',
            middleware: VIEW_PERM,
            responses: { 200: { description: 'counts map' } },
        },
        async (c) => {
            try {
                const orgCtx = await resolveTrustedOrganization(c);
                if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);

                const today = todayDateOnly();
                const policies = await prisma.timeTrackingPolicies.findMany({
                    where: { organizationId: orgCtx.organizationId, deletedAt: null },
                    select: { id: true },
                });
                const counts = {};
                for (const p of policies) counts[p.id] = 0;

                // One grouped query for ALL policies — distinct (policyId,
                // employeeId) pairs inside the current window.
                const grouped = await prisma.timeTrackingPolicyAssignments.groupBy({
                    by: ['policyId', 'employeeId'],
                    where: {
                        organizationId: orgCtx.organizationId,
                        ...currentWindowWhere(today),
                    },
                });
                for (const g of grouped) {
                    if (counts[g.policyId] !== undefined) counts[g.policyId] += 1;
                }
                const total = Object.values(counts).reduce((a, b) => a + b, 0);
                return c.json({ counts, total }, 200);
            } catch (e) {
                const r = grpcErrorJson(e);
                return c.json(r.body, r.status);
            }
        }
    );

    // GET /time-tracking-policies/assignments  (registered BEFORE /:id)
    // Organization-wide Allocation page: employees (server-paginated, with
    // search + department/location/branch/capture-scheme filters) merged with
    // their CURRENT EXPLICIT policy assignment. Employees without an explicit
    // assignment return policy_id '' — the org default is NEVER presented as
    // an explicit assignment (locked rule 4).
    openapi(
        {
            method: 'get',
            path: '/time-tracking-policies/assignments',
            tags: ['Time Tracking Policy'],
            summary: 'Organization-wide employee policy allocation list (paginated)',
            middleware: VIEW_PERM,
            responses: { 200: { description: 'Allocation rows' }, 400: { description: 'Validation error' } },
        },
        async (c) => {
            try {
                const pageRaw = c.req.query('page');
                const limitRaw = c.req.query('limit');
                const q = {
                    page: pageRaw === undefined || pageRaw === ''
                        ? 1
                        : z.coerce.number().int().min(1).parse(pageRaw),
                    limit: limitRaw === undefined || limitRaw === ''
                        ? 10
                        : z.coerce.number().int().min(1).max(100).parse(limitRaw),
                    search: (c.req.query('search') || '').slice(0, 200) || undefined,
                    department_ids: idList(c.req.query('department_id')),
                    location_ids: idList(c.req.query('location_id')),
                    branch_ids: idList(c.req.query('branch_id')),
                    sources: String(c.req.query('sources') || '')
                        .split(',').map(s => s.trim()).filter(s => ['BIO_METRIC', 'WEB', 'REMOTE'].includes(s)),
                };
                const orgCtx = await resolveTrustedOrganization(c);
                if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);
                const organizationId = orgCtx.organizationId;
                const today = todayDateOnly();

                // Policies of THIS organization (small) — needed for the
                // capture-scheme filter (locked rule 12: filter on
                // policy.sources, NOT a separate captureScheme field).
                const policies = await prisma.timeTrackingPolicies.findMany({
                    where: { organizationId, deletedAt: null },
                });
                const policyById = new Map(policies.map(p => [p.id, p]));

                const where = { organizationId, deletedAt: null };
                if (q.search) where.OR = employeeSearchOr(q.search);
                if (q.location_ids.length) {
                    where.locationId = q.location_ids.length === 1 ? q.location_ids[0] : { in: q.location_ids };
                }
                if (q.branch_ids.length) {
                    where.branchId = q.branch_ids.length === 1 ? q.branch_ids[0] : { in: q.branch_ids };
                }
                if (q.department_ids.length) {
                    const deptIds = await expandDepartmentIds(organizationId, q.department_ids);
                    where.departmentAssignments = { some: { departmentId: { in: deptIds } } };
                }

                // Capture-scheme filter (OR over selected sources): only
                // employees whose CURRENT explicit assignment's policy carries
                // a selected source. Applied BEFORE pagination so counts stay
                // correct.
                if (q.sources.length) {
                    const current = await prisma.timeTrackingPolicyAssignments.findMany({
                        where: { organizationId, ...currentWindowWhere(today) },
                        select: { employeeId: true, policyId: true },
                    });
                    const allowed = [
                        ...new Set(
                            current
                                .filter(r => {
                                    const p = policyById.get(r.policyId);
                                    return p && (p.sources || []).some(s => q.sources.includes(s));
                                })
                                .map(r => r.employeeId)
                        ),
                    ];
                    where.id = { in: allowed }; // empty array -> zero rows
                }

                const [total, employees] = await Promise.all([
                    prisma.organizationEmployees.count({ where }),
                    prisma.organizationEmployees.findMany({
                        where,
                        orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
                        skip: (q.page - 1) * q.limit,
                        take: q.limit,
                        include: EMPLOYEE_INCLUDE,
                    }),
                ]);

                // Current EXPLICIT assignment for this page's employees only.
                const pageIds = employees.map(e => e.id);
                const currentRows = pageIds.length
                    ? await prisma.timeTrackingPolicyAssignments.findMany({
                        where: {
                            organizationId,
                            employeeId: { in: pageIds },
                            ...currentWindowWhere(today),
                        },
                        orderBy: { effectiveFrom: 'desc' },
                    })
                    : [];
                const currentByEmp = new Map();
                for (const row of currentRows) {
                    if (!currentByEmp.has(row.employeeId)) currentByEmp.set(row.employeeId, row);
                }

                const rows = employees.map(emp => {
                    const cur = currentByEmp.get(emp.id);
                    const policy = cur ? policyById.get(cur.policyId) : null;
                    return {
                        ...ttpEmployeeFields(emp),
                        policy_id: policy ? policy.id : '',
                        policy_name: policy ? policy.name : '',
                        policy_sources: policy ? (policy.sources || []) : [],
                        is_default_policy: policy ? !!policy.isDefault : false,
                        effective_from: cur ? dateOnlyStr(cur.effectiveFrom) : '',
                        effective_to: cur && cur.effectiveTo ? dateOnlyStr(cur.effectiveTo) : '',
                    };
                });

                return c.json({
                    rows,
                    total,
                    page: q.page,
                    limit: q.limit,
                    total_pages: Math.ceil(total / q.limit),
                }, 200);
            } catch (e) {
                if (e instanceof ZodError) return c.json({ error: 'Validation failed', details: zodDetails(e) }, 400);
                const r = grpcErrorJson(e);
                return c.json(r.body, r.status);
            }
        }
    );

    // GET /time-tracking-policies/:id
    openapi(
        {
            method: 'get',
            path: '/time-tracking-policies/{id}',
            tags: ['Time Tracking Policy'],
            summary: 'Get a time tracking policy',
            middleware: VIEW_PERM,
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { 200: { description: 'Policy' }, 404: { description: 'Not found' } },
        },
        async (c) => {
            try {
                const orgCtx = await resolveTrustedOrganization(c);
                if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);

                const res = await grpcCall('GetTimeTrackingPolicy', {
                    policy_id: c.req.param('id'),
                    organization_id: orgCtx.organizationId,
                });
                return c.json(res, 200);
            } catch (e) {
                const r = grpcErrorJson(e);
                return c.json(r.body, r.status);
            }
        }
    );

    // PUT /time-tracking-policies/:id
    openapi(
        {
            method: 'put',
            path: '/time-tracking-policies/{id}',
            tags: ['Time Tracking Policy'],
            summary: 'Update a time tracking policy (full replace of provided fields)',
            middleware: MANAGE_PERM,
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: { content: { 'application/json': { schema: updatePolicySchema } } },
            responses: {
                200: { description: 'Updated' },
                400: { description: 'Validation error' },
                404: { description: 'Not found' },
                409: { description: 'Duplicate default policy' },
            },
        },
        async (c) => {
            try {
                const body = updatePolicySchema.parse(await c.req.json());
                const orgCtx = await resolveTrustedOrganization(c);
                if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);

                const res = await grpcCall('UpdateTimeTrackingPolicy', {
                    policy_id: c.req.param('id'),
                    organization_id: orgCtx.organizationId,
                    name: body.name,
                    description: body.description ?? '',
                    status: body.status ?? '',
                    is_default: body.is_default,
                    sources: body.sources ?? [],
                    capture_json: sectionJson(body.capture),
                    regularisation_json: sectionJson(body.regularisation),
                    remote_json: sectionJson(body.remote),
                    web_json: sectionJson(body.web),
                    approval_json: sectionJson(body.approval),
                });
                return c.json(res, 200);
            } catch (e) {
                if (e instanceof ZodError) return c.json({ error: 'Validation failed', details: zodDetails(e) }, 400);
                const r = grpcErrorJson(e);
                return c.json(r.body, r.status);
            }
        }
    );

    // PUT /time-tracking-policies/:id/sections/:section
    // Validates ONLY the submitted section (strict Zod + conditional rules in
    // the attendance-service), updates ONLY that JSON column; every other
    // section and all root fields are preserved (single-field update).
    openapi(
        {
            method: 'put',
            path: '/time-tracking-policies/{id}/sections/{section}',
            tags: ['Time Tracking Policy'],
            summary: 'Update a single configuration section of a policy (wizard section save)',
            middleware: MANAGE_PERM,
            parameters: [
                { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
                { name: 'section', in: 'path', required: true, schema: { type: 'string', enum: SECTION_NAMES } },
            ],
            requestBody: { content: { 'application/json': { schema: sectionSchema } } },
            responses: {
                200: { description: 'Section updated; full policy returned' },
                400: { description: 'Section validation error' },
                404: { description: 'Policy not found in organization' },
            },
        },
        async (c) => {
            try {
                const section = sectionPathParamSchema.parse(c.req.param('section'));
                const body = sectionSchema.parse(await c.req.json());
                const orgCtx = await resolveTrustedOrganization(c);
                if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);

                const res = await grpcCall('UpdateTimeTrackingPolicySection', {
                    policy_id: c.req.param('id'),
                    organization_id: orgCtx.organizationId,
                    section,
                    section_json: JSON.stringify(body),
                });
                return c.json(res, 200);
            } catch (e) {
                if (e instanceof ZodError) return c.json({ error: 'Validation failed', details: zodDetails(e) }, 400);
                const r = grpcErrorJson(e);
                return c.json(r.body, r.status);
            }
        }
    );

    // DELETE /time-tracking-policies/:id  (archive / soft delete)
    openapi(
        {
            method: 'delete',
            path: '/time-tracking-policies/{id}',
            tags: ['Time Tracking Policy'],
            summary: 'Archive (soft delete) a time tracking policy',
            middleware: MANAGE_PERM,
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { 200: { description: 'Archived' }, 404: { description: 'Not found' } },
        },
        async (c) => {
            try {
                const orgCtx = await resolveTrustedOrganization(c);
                if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);

                const res = await grpcCall('ArchiveTimeTrackingPolicy', {
                    policy_id: c.req.param('id'),
                    organization_id: orgCtx.organizationId,
                });
                return c.json(res, 200);
            } catch (e) {
                const r = grpcErrorJson(e);
                return c.json(r.body, r.status);
            }
        }
    );

    // POST /time-tracking-policies/:id/assignments
    openapi(
        {
            method: 'post',
            path: '/time-tracking-policies/{id}/assignments',
            tags: ['Time Tracking Policy'],
            summary: 'Assign an employee to the policy (effective-dated, history preserved)',
            middleware: MANAGE_PERM,
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: { content: { 'application/json': { schema: assignSchema } } },
            responses: {
                201: { description: 'Assigned' },
                400: { description: 'Validation error' },
                404: { description: 'Employee or policy not found in organization' },
                409: { description: 'Overlapping assignment' },
            },
        },
        async (c) => {
            try {
                const body = assignSchema.parse(await c.req.json());
                const orgCtx = await resolveTrustedOrganization(c);
                if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);

                const res = await grpcCall('AssignTimeTrackingPolicy', {
                    organization_id: orgCtx.organizationId,
                    employee_id: body.employee_id,
                    policy_id: c.req.param('id'),
                    effective_from: body.effective_from,
                    effective_to: body.effective_to ?? '',
                });
                return c.json(res, 201);
            } catch (e) {
                if (e instanceof ZodError) return c.json({ error: 'Validation failed', details: zodDetails(e) }, 400);
                const r = grpcErrorJson(e);
                return c.json(r.body, r.status);
            }
        }
    );

    // POST /time-tracking-policies/:id/assignments/bulk
    // Phase 3 — atomic all-or-nothing bulk assignment: the service validates
    // the whole batch (policy ACTIVE, every employee in-org) and creates every
    // row inside ONE transaction. Any conflict rejects the ENTIRE operation
    // (no partial success) with { error, code, employee_ids } identifying the
    // conflicting employee(s).
    openapi(
        {
            method: 'post',
            path: '/time-tracking-policies/{id}/assignments/bulk',
            tags: ['Time Tracking Policy'],
            summary: 'Atomically assign many employees to the policy (no partial success)',
            middleware: MANAGE_PERM,
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: { content: { 'application/json': { schema: bulkAssignSchema } } },
            responses: {
                201: { description: 'All assignments created' },
                400: { description: 'Validation error' },
                404: { description: 'Policy or employee(s) not in organization' },
                409: { description: 'Policy not assignable or overlapping employee' },
            },
        },
        async (c) => {
            try {
                const body = bulkAssignSchema.parse(await c.req.json());
                const orgCtx = await resolveTrustedOrganization(c);
                if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);

                const res = await grpcCall('BulkAssignTimeTrackingPolicy', {
                    organization_id: orgCtx.organizationId,
                    policy_id: c.req.param('id'),
                    employee_ids: body.employee_ids,
                    effective_from: body.effective_from,
                    effective_to: body.effective_to ?? '',
                });
                return c.json(res, 201);
            } catch (e) {
                if (e instanceof ZodError) return c.json({ error: 'Validation failed', details: zodDetails(e) }, 400);
                const r = grpcErrorJson(e);
                return c.json(r.body, r.status);
            }
        }
    );

    // GET /time-tracking-policies/:id/assignments
    // Phase 3 upgrade: with any of page/limit/search/current_only the route
    // ALSO returns a paginated, employee-enriched `employees` page (Keka-style
    // Employees tab). Without params the legacy raw `assignments` payload is
    // byte-for-byte unchanged (existing consumers + Phase 1/2 tests).
    // Default scope of the enriched page = CURRENT explicit assignments only
    // (current_only=false exposes history/latest-per-employee).
    openapi(
        {
            method: 'get',
            path: '/time-tracking-policies/{id}/assignments',
            tags: ['Time Tracking Policy'],
            summary: 'List employee assignments for the policy (paginated/enriched with params)',
            middleware: VIEW_PERM,
            parameters: [
                { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
                { name: 'page', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
                { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100 } },
                { name: 'search', in: 'query', required: false, schema: { type: 'string' } },
                { name: 'current_only', in: 'query', required: false, schema: { type: 'string', enum: ['true', 'false'] } },
            ],
            responses: { 200: { description: 'Assignments (+ employees page when paginated)' } },
        },
        async (c) => {
            try {
                const orgCtx = await resolveTrustedOrganization(c);
                if (!orgCtx.ok) return c.json({ error: orgCtx.error }, orgCtx.status);
                const organizationId = orgCtx.organizationId;
                const policyId = c.req.param('id');

                const raw = c.req.query();
                const enriched =
                    raw.page !== undefined ||
                    raw.limit !== undefined ||
                    raw.search !== undefined ||
                    raw.current_only !== undefined;

                const listRes = await grpcCall('ListTimeTrackingPolicyAssignments', {
                    organization_id: organizationId,
                    policy_id: policyId,
                    employee_id: '',
                });
                if (!enriched) return c.json(listRes, 200);

                const q = policyAssignmentsQuerySchema.parse({
                    page: raw.page,
                    limit: raw.limit,
                    search: raw.search,
                    current_only: raw.current_only,
                });

                // Enriched mode validates organization ownership (foreign or
                // unknown policy -> 404) via the existing Get RPC.
                await grpcCall('GetTimeTrackingPolicy', {
                    policy_id: policyId,
                    organization_id: organizationId,
                });

                const all = listRes.assignments || [];
                const currentOnly = q.current_only !== 'false';
                const today = dateOnlyStr(todayDateOnly());
                const candidates = currentOnly
                    ? all.filter(r => r.effective_from && r.effective_from <= today
                        && (!r.effective_to || r.effective_to >= today))
                    : all;

                // Latest row per employee (history collapses to one row; the
                // current window is already unique per employee by rule 8).
                const byEmp = new Map();
                for (const row of candidates) {
                    const prev = byEmp.get(row.employee_id);
                    if (!prev || row.effective_from > prev.effective_from) {
                        byEmp.set(row.employee_id, row);
                    }
                }
                const assignmentRows = [...byEmp.values()];
                const employeeIds = assignmentRows
                    .map(r => r.employee_id)
                    .filter(id => OBJECT_ID_RE.test(id));

                const page = q.page || 1;
                const limit = q.limit || 10;
                let total = 0;
                let employees = [];
                if (employeeIds.length) {
                    const where = {
                        id: { in: employeeIds },
                        organizationId,
                        deletedAt: null,
                    };
                    if (q.search) where.OR = employeeSearchOr(q.search);
                    total = await prisma.organizationEmployees.count({ where });
                    employees = await prisma.organizationEmployees.findMany({
                        where,
                        orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
                        skip: (page - 1) * limit,
                        take: limit,
                        include: EMPLOYEE_INCLUDE,
                    });
                }

                const rowByEmp = new Map(assignmentRows.map(r => [r.employee_id, r]));
                const employeesOut = employees.map(emp => {
                    const a = rowByEmp.get(emp.id);
                    return {
                        assignment_id: a?.id || '',
                        ...ttpEmployeeFields(emp),
                        effective_from: a?.effective_from || '',
                        effective_to: a?.effective_to || '',
                        status: assignmentStatusOf(a?.effective_from || '', a?.effective_to || ''),
                    };
                });

                return c.json({
                    ...listRes,
                    employees: employeesOut,
                    total,
                    page,
                    limit,
                    total_pages: Math.ceil(total / limit),
                }, 200);
            } catch (e) {
                if (e instanceof ZodError) return c.json({ error: 'Validation failed', details: zodDetails(e) }, 400);
                const r = grpcErrorJson(e);
                return c.json(r.body, r.status);
            }
        }
    );
}
