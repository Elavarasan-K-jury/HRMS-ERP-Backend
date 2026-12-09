/* ------------------------------------------------------------------ */
/* 🌱 Environment Setup                                                */
/* ------------------------------------------------------------------ */
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { trafficMiddleware } from "./middlewares/traffic.middleware.js";
import { publishTrafficEvent } from "./queue/traffic.publisher.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const log = console.log;

// Load root .env (../../.env from apps/api-gateway/server.js)
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

log('🔍 EMP_CAT_SERVICE_ADDR =', process.env.EMP_CAT_SERVICE_ADDR);
log('🔍 ORG_SERVICE_ADDR =', process.env.ORG_SERVICE_ADDR);
log('🔍 EMP_SERVICE_ADDR =', process.env.EMP_SERVICE_ADDR);
log('🔍 ADMIN_SERVICE_ADDR =', process.env.ADMIN_SERVICE_ADDR);
log('🔍 ORG_DEPT_SERVICE_ADDR =', process.env.ORG_DEPT_SERVICE_ADDR);
log('🔍 EMP_DEPT_SERVICE_ADDR =', process.env.EMP_DEPT_SERVICE_ADDR);
log('🔍 ORG_DESG_SERVICE_ADDR =', process.env.ORG_DESG_SERVICE_ADDR);
log("🔍 SHIFT_SERVICE =", process.env.SHIFT_SERVICE_ADDR);
log("🔍 SHIFT_ASSIGNMENT_SERVICE =", process.env.SHIFT_ASSIGNMENT_SERVICE_ADDR);
log("🔍 SHIFT_POLICY_SERVICE =", process.env.SHIFT_POLICY_SERVICE_ADDR);
log("🔍 ATTENDANCE_SERVICE =", process.env.ATTENDANCE_SERVICE_ADDR);
log("🔍 ATTENDANCE_LOG_SERVICE =", process.env.ATTENDANCE_LOG_SERVICE_ADDR);
log("🔍 APPROVAL_SERVICE =", process.env.APPROVAL_SERVICE_ADDR);
log('🔍 LEAVE_TYPES_ADDR =', process.env.LEAVE_TYPE_SERVICE_ADDR);
log('🔍 LEAVE_REQUESTS_ADDR =', process.env.LEAVE_REQUEST_SERVICE_ADDR);
log('🔍 HOLIDAYS_ADDR =', process.env.HOLIDAY_SERVICE_ADDR);
log('🔍 HOLIDAY_POLICY_ADDR =', process.env.HOLIDAY_POLICY_SERVICE_ADDR);
log('🔍 USAGE_TYPE_ADDR =', process.env.USAGE_TYPE_SERVICE_ADDR);
log('🔍 EXPENSE_CATEGORY_ADDR =', process.env.EXPENSE_CATEGORY_SERVICE_ADDR);
log('🔍 EXPENSE_POLICY_ADDR =', process.env.EXPENSE_POLICY_SERVICE_ADDR);
log()
log('---------------------------------------------------');

/* ------------------------------------------------------------------ */
/* 📦 Imports                                                          */
/* ------------------------------------------------------------------ */
import { OpenAPIHono } from '@hono/zod-openapi';
import { swaggerUI } from '@hono/swagger-ui';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';

import { ipWhitelist } from './middlewares/ip_whitelist.js';
import { rateLimiter } from './middlewares/rate_limiter.js';
import { withQueue } from './middlewares/request_queue.js';
import { penalizationPolicyClient } from './grpc/penalization_policy.client.js';
import { resolveTrustedOrganization } from './utils/organization_context.js';
import { prisma } from '@jury-hrms/db/client.js';
import { requestLogger } from './middlewares/req_logged.js';
import { withServiceMetrics } from './middlewares/service_metrics.js';
import { usageMiddleware } from './middlewares/usage_tracking.js';
import { authAdmin } from './middlewares/auth_admin.js';
import { authAdminOrEmployee } from './middlewares/auth_admin_employee.js';
import { authEmployee } from './middlewares/auth_employee.js';
import { organizationIpEnforcement } from './middlewares/organization_ip_enforcement.js';


import registerOrganizationRoutes from './routes/organization.routes.js';
import registerIpNetworkRoutes from './routes/ip_network.routes.js';
import registerEmployeeCategoryRoutes from './routes/employee_category.routes.js';
import registerEmployeeRoutes from './routes/employee.routes.js';
import registerAdminRoutes from './routes/admin.routes.js';
import registerOrgDepartmentRoutes from './routes/org_department.routes.js';
import registerOrgDesignationRoutes from './routes/org_designation.routes.js';
import registerEmployeeDepartmentRoutes from './routes/emp_department.routes.js';
import registerShiftRoutes from './routes/shift.routes.js';
import registerShiftAssignmentRoutes from './routes/shift_assignment.routes.js';
import registerShiftPolicyRoutes from './routes/shift_policy.routes.js';
import registerWeeklyOffPolicyRoutes from './routes/weeklyOffPolicy.routes.js';
import registerWeeklyOffAssignmentRoutes from './routes/weeklyOffAssignment.routes.js';
import registerProbationPolicyRoutes from './routes/probation_policy.routes.js';
import registerPayGradeRoutes from './routes/pay_grade.routes.js';
import registerNoticePeriodPolicyRoutes from './routes/notice_period_policy.routes.js';
import registerAttendanceRoutes from './routes/attendance.routes.js';
import registerAttendanceLogRoutes from './routes/attendance_logs.routes.js';
import registerAttendanceRegularisationRoutes from './routes/attendanceRegularisation.routes.js';
import registerCompOffRoutes from './routes/compOff.routes.js';
import registerOnDutyRoutes from './routes/onDuty.routes.js';
import registerAttendanceRequestsRoutes from './routes/attendanceRequests.routes.js';
import registerOvertimeRequestsRoutes from './routes/overtimeRequests.routes.js';
// Phase 1 — Time Tracking Policy foundation (new attendance flow).
import registerTimeTrackingPolicyRoutes from './routes/timeTrackingPolicy.routes.js';
import registerPenalizationPolicyRoutes from './routes/penalizationPolicy.routes.js';
import registerApprovalRoutes from './routes/approval.routes.js';
import registerHierarchyRoutes from './routes/hierarchy.routes.js';
import registerHealthRoutes from './routes/health.routes.js';
import registerLeaveTypeRoutes from './routes/leaveType.routes.js';
import registerLeaveRequestRoutes from './routes/leaveRequest.routes.js';
import registerHolidayRoutes from './routes/holidays.routes.js';
import registerHolidayPolicyRoutes from './routes/holidayPolicy.routes.js';
import registerSalaryRoutes from './routes/salary.routes.js';
import registerSalaryComponentsRoutes from './routes/salary-components.routes.js';
import registerSalaryTemplateRoutes from './routes/salary_template.routes.js';
import registerReportsRoutes from './routes/report.routes.js';
import registerBranchRoutes from './routes/branch.routes.js';
import registerLegalEntityRoutes from './routes/legal_entity.routes.js';
import registerLocationRoutes from './routes/location.routes.js';
import registerUsageTypeRoutes from './routes/usage_type.routes.js';
import registerExpenseCategoryRoutes from './routes/expense_category.routes.js';
import registerExpensePolicyRoutes from './routes/expense_policy.routes.js';
import registerEmployeeDocumentRoutes from './routes/employee_document.routes.js';
import registerEmployeeProfileSelfRoutes from './routes/employee_profile_self.routes.js';
import registerOrganizationDocumentRoutes from './routes/organization_document.routes.js';
import registerFinanceRoutes from './routes/finance.routes.js';
import registerSalaryRangeRoutes from './routes/salary-range.routes.js';
import registerStorageRoutes from './routes/storage.routes.js';
import registerFileRoutes from './routes/file.routes.js';
import registerPayslipRoutes from './routes/payslip.routes.js';
import registerExpenseRoutes from './routes/expense.routes.js';
import registerPayrollRoutes from './routes/payroll.routes.js';

/* ------------------------------------------------------------------ */
/* 🏗️  App Setup                                                       */
/* ------------------------------------------------------------------ */

// Initialize Hono app with Zod/OpenAPI hook
const app = new OpenAPIHono({
    defaultHook: (result, c) => {
        if (!result.success) return c.json({ error: result.error }, 400);
    },
});

function parseList(envValue = "") {
    return envValue
        .split(",")
        .map(v => v.trim())
        .filter(Boolean);
}

function ipToRegex(ip) {
    // 192.168.68.*
    if (ip.endsWith(".*")) {
        const base = ip
            .replace(".*", "")
            .replace(/\./g, "\\.");
        return new RegExp(`^${base}\\.\\d+$`);
    }

    // exact IP (IPv4 / IPv6 / localhost)
    return new RegExp(`^${ip.replace(/\./g, "\\.")}$`);
}

const allowedIPs = parseList(process.env.ALLOWED_IPS)
    .map(ipToRegex);

const allowedDomains = parseList(process.env.ALLOWED_DOMAINS);

app.use(
    "*",
    cors({
        origin: (origin) => {
            // allow curl / mobile apps / server-to-server
            if (!origin) return true

            let hostname
            try {
                hostname = new URL(origin).hostname
            } catch {
                console.warn("Invalid origin:", origin)
                return false
            }

            console.log("CORS origin:", origin)
            console.log("Parsed hostname:", hostname)

            // ✅ Check IPs
            for (const regex of allowedIPs) {
                if (regex.test(hostname)) {
                    return origin
                }
            }

            // ✅ Check domains & subdomains
            for (const domain of allowedDomains) {
                if (
                    hostname === domain ||
                    hostname.endsWith(`.${domain}`)
                ) {
                    return origin
                }
            }

            console.warn("CORS BLOCKED:", origin)
            return false
        },
        methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        credentials: true,
    })
);


// Common middlewares
app.use('*', requestLogger); // 📝 Log requests
app.use('*', ipWhitelist); // 🛡️ IP Whitelist
app.use('*', rateLimiter); // ⏱️ Rate limiting
const detectServiceByPath = (c) => {
    const p = new URL(c.req.url).pathname;

    // global “cross-cutting” routes
    if (p.includes("/hierarchy")) return "hierarchy";
    if (p.includes("/login") || p.includes("/token") || p.startsWith("/auth")) return "auth";

    // Helper: matches exact segment prefix (avoids "/admin" matching "/adminsX" weirdness)
    const startsWithAny = (prefixes) => prefixes.some((x) => p.startsWith(x));

    // Service routing map (add/edit here)
    const routes = [
        // ORGANIZATION
        { service: "organization", prefixes: ["/organizations", "/organization"] },

        { service: "organization_ip_network", prefixes: ["/ip-networks"] },

        // LEGAL ENTITIES
        { service: "legal_entity", prefixes: ["/legal-entities", "/legal-entity"] },

        // EMPLOYEES
        { service: "employee", prefixes: ["/employees", "/employee"] },

        // EMPLOYEE CATEGORIES (keeping your typo path too)
        { service: "employee_category", prefixes: ["/employee-categories", "/employee-categorie"] },

        // PROBATION POLICIES
        { service: "probation_policy", prefixes: ["/probation-policies"] },

        { service: "pay_grade", prefixes: ["/pay-grades"] },

        // USAGE TYPES & EXPENSE CATEGORIES
        { service: "usage_type", prefixes: ["/usage-types"] },
        { service: "expense_category", prefixes: ["/expense-categories"] },
        { service: "expense_policy", prefixes: ["/expense-policies"] },
        { service: "employee_document", prefixes: ["/employee-documents"] },
        { service: "organization_document", prefixes: ["/organization-documents"] },

        // DEPARTMENTS
        { service: "department", prefixes: ["/departments", "/department"] },

        // DESIGNATIONS
        { service: "designation", prefixes: ["/designations", "/designation"] },

        // ADMIN USERS (cover both)
        { service: "admin", prefixes: ["/admins", "/admin"] },

        // APPROVAL
        { service: "approval", prefixes: ["/approval"] },

        // ATTENDANCE
        { service: "attendance", prefixes: ["/attendance", "/attendance-policies"] },

        // TIME TRACKING POLICY (Phase 1 — new attendance foundation)
        { service: "time_tracking_policy", prefixes: ["/time-tracking-policies", "/penalization-policies"] },

        // FINANCE / SALARY
        { service: "finance", prefixes: ["/finance", "/salary"] },

        // GEO FENCES
        { service: "geo_fence", prefixes: ["/geo-fences"] },

        // HOLIDAYS / HOLIDAY POLICIES
        { service: "holiday", prefixes: ["/holidays", "/holiday-policies"] },

        // LEAVE
        { service: "leave", prefixes: ["/leave", "/leave-types"] },

        // NETWORK POLICIES
        { service: "network_policy", prefixes: ["/network-policies"] },

        // REPORTS
        { service: "reports", prefixes: ["/reports"] },

        // SERVICE METRICS
        { service: "service_metrics", prefixes: ["/service-metrics"] },

        // SHIFTS
        {
            service: "shift",
            prefixes: ["/shifts", "/shift-policies", "/shift-assignments"],
        },

        // STORAGE
        {
            service: "storage",
            prefixes: ["/folders", "/files"],
        },

    ];

    for (const r of routes) {
        if (startsWithAny(r.prefixes)) return r.service;
    }

    return "api-gateway";
};


app.use('*', usageMiddleware({
    serviceNameResolver: (c) =>
        c.req.header("x-target-service") || detectServiceByPath(c),

    moduleResolver: (c) =>
        c.req.header("x-module") || detectServiceByPath(c), // optional
    featureResolver: (c) => "generic"
})
); // 📈 Usage tracking

app.use(
    "*",
    trafficMiddleware({
        serviceNameResolver: (c) =>
            c.req.header("x-target-service") || detectServiceByPath(c),

        moduleResolver: (c) =>
            c.req.header("x-module") || null, // optional

        publish: publishTrafficEvent
    })
);
// Auth middleware for protected admin routes
app.use('/admin/*', authAdmin);
app.use('/admins/*', authAdmin);

// Shift assignments: shared by admin portal (mutations + list) and employee portal
// (GET own assignments). Dual admin/employee scope; per-route checks inside handlers.
app.use('/shift-assignments/*', authAdminOrEmployee);

// Shift master read/mutation routes: same dual-scope guard (admin portal
// Shift Master + employee portal profile shift drawer both send Bearer tokens).
app.use('/shifts', authAdminOrEmployee);
app.use('/shifts/*', authAdminOrEmployee);

// Weekly off assignments: admin portal (Job tab, Assignments tab) reads and
// mutates; employee portal reads own assignment only. Dual admin/employee
// scope; per-route ownership checks inside handlers.
app.use('/weekly-off/assignments', authAdminOrEmployee);
app.use('/weekly-off/assignments/*', authAdminOrEmployee);

// Weekly off policies: org-admin only (policy admin UI). The employee portal
// has no consumer of these routes.
app.use('/weekly-off/policies', authAdmin);
app.use('/weekly-off/policies/*', authAdmin);

// Auth middleware for probation policy routes (permission-gated)
app.use('/probation-policies/*', authAdmin);
app.use('/notice-period-policies/*', authAdmin);

// Auth middleware for approval routes
app.use('/approval/*', authAdmin);

// Auth middleware for pay-grade and expense routes
app.use('/pay-grades/*', authAdmin);
app.use('/ip-networks', authAdmin);
app.use('/ip-networks/*', authAdmin);
app.use('/usage-types/*', authAdmin);
app.use('/expense-categories/*', authAdmin);
app.use('/expense-policies/*', authAdmin);
// Attendance regularisation: dual portal API (employee submits own requests,
// admin portal reviews/manages via regularisation UI + requirePermission).
app.use('/attendance/penalties', authAdmin);
app.use('/attendance/penalties/*', authAdmin);
app.use('/attendance/regularise/bulk', authAdmin);
app.use('/attendance/regularise/*', authAdminOrEmployee);
// On-Duty (OD): employee submits own requests, admin/manager reviews/manages.
app.use('/attendance/on-duty', authAdminOrEmployee);
app.use('/attendance/on-duty/*', authAdminOrEmployee);
app.use('/attendance/requests', authAdminOrEmployee);
app.use('/attendance/requests/*', authAdminOrEmployee);
app.use('/attendance/overtime-requests', authAdminOrEmployee);
app.use('/attendance/overtime-requests/*', authAdminOrEmployee);
app.use('/attendance/partial-day-requests', authAdminOrEmployee);
app.use('/attendance/partial-day-requests/*', authAdminOrEmployee);
app.use('/attendance/my-penalization-policy', authAdminOrEmployee);
// Comp-off: employee requests + admin/manager view
app.use('/comp-off/*', authAdminOrEmployee);
app.use('/employee-documents/my/*', authEmployee);
app.use('/employee-documents/*', authAdmin);
app.use('/employee-profile/my/*', authEmployee);
app.use('/organization-documents/*', authAdmin);

// Centralized file serving is auth-protected (supports ?token= for <img> tags)
app.use('/file/*', authAdmin);

// ---- Phase 3D: attendance route authentication (endpoint-by-endpoint audit) ----
// All /attendance* endpoints are portal-facing (Employee Portal + Admin Portal
// stores); no device/import/background/internal HTTP consumers exist.
// Dual-scope (employee + admin portal callers):
// Biometric provisioning is admin-only; the device punch endpoint is
// device-key authenticated inside attendance.routes.js (no JWT). The manual
// console punch uses the normal JWT (employee self / admin on behalf).
app.use('/attendance/biometric/manual-punch', authAdminOrEmployee);
app.use('/attendance/biometric/devices', authAdmin);
app.use('/attendance/biometric/devices/*', authAdmin);
app.use('/attendance/check-in', authAdminOrEmployee);
app.use('/attendance/check-out', authAdminOrEmployee);
app.use('/attendance/recompute', authAdminOrEmployee);
// Exact '/attendance': GET list is used by both portals; POST (manual create /
// payroll run) is admin-only -> method-classified dispatch over existing auth.
app.use('/attendance', (c, next) =>
    c.req.method === 'POST' ? authAdmin(c, next) : authAdminOrEmployee(c, next)
);
// Admin-portal only attendance APIs:
app.use('/attendance/organization-monthly', authAdmin);
app.use('/attendance/report', authAdmin);
app.use('/attendance/report/*', authAdmin);
// Raw punch history is read by BOTH portals: the employee portal shows the
// clock-in/out timeline for the logged-in employee (self scope enforced in
// attendance_logs.routes.js), the admin portal uses it for audit views.
app.use('/attendance/logs', authAdminOrEmployee);
app.use('/attendance-policies', authAdmin);
app.use('/attendance-policies/*', authAdmin);
app.use('/network-policies', authAdmin);
app.use('/network-policies/*', authAdmin);
app.use('/geo-fences', authAdmin);
app.use('/geo-fences/*', authAdmin);

// ---- Phase 1: Time Tracking Policy foundation ----
// GET /time-tracking-policies/resolve is shared with the Employee Portal
// (Phase 3C): read-only SELF resolution only — the employee-scope guard lives
// in the route middleware, and the organization comes from the trusted
// employee record (resolveTrustedOrganization). Every other method/endpoint
// in this namespace (list/create/update/delete/assign/bulk/counts/allocation)
// remains admin-only. Classifier pattern mirrors the /holidays/* registration.
app.use('/time-tracking-policies/*', (c, next) => {
    const path = new URL(c.req.url).pathname;
    return path === '/time-tracking-policies/resolve' && c.req.method === 'GET'
        ? authAdminOrEmployee(c, next)
        : authAdmin(c, next);
});
app.use('/penalization-policies', authAdmin);
app.use('/penalization-policies/*', authAdmin);
app.use('/attendance/penalization-policies', authAdmin);
app.use('/attendance/penalization-policies/*', authAdmin);

// ---- Phase 3D: holidays route authentication (endpoint-by-endpoint audit) ----
// All /holidays endpoints are portal-facing; no public/background consumers.
// NOTE: Hono '/holidays/*' also matches the bare '/holidays' path, so a single
// classifying registration covers both: GET list is shared by both portals
// (employee calendar + admin management); POST create and every subresource
// (by-id CRUD, available-years, calendar view, bulk-import) are admin-only.
app.use('/holidays/*', (c, next) => {
    const path = new URL(c.req.url).pathname;
    return path === '/holidays' && c.req.method === 'GET'
        ? authAdminOrEmployee(c, next)
        : authAdmin(c, next);
});

// Organization IP enforcement (Phase 3C) - single authoritative enforcement
// point. Registered AFTER all auth middlewares above (principal established)
// and BEFORE route handlers (denied requests never reach handlers).
// No principal (public/unauthenticated routes) -> skipped by design.
app.use('*', organizationIpEnforcement);

// Health check
app.get('/', (c) => c.text('🚀 Jury-HRMS API Gateway is running!'));
app.get('/__debug/routes', (c) => c.json({routes: app.routes.filter(r=>String(r.path).includes('penaliz')||String(r.path).includes('regularis')).map(r=>({method:r.method,path:r.path}))}));
app.get('/__debug/ping-penalization', (c)=>c.json({ok:true}));
app.get('/penalization-policies/__ping', (c)=>c.json({ok:true, where:'direct'}));

// Fallback: direct penalization policy routes (workaround for OpenAPI route match issue)
{
  const grpcCall = (method, payload) => new Promise((resolve, reject) => penalizationPolicyClient[method](payload, (err, resp) => err ? reject(err) : resolve(resp)));
  const toPolicy = (resp) => {
    const p = resp?.policy || resp; if (!p?.id) return null;
    let rules = {}; try { rules = p.rules_json ? JSON.parse(p.rules_json) : {}; } catch { rules = {}; }
    return { id:p.id, organization_id:p.organization_id, name:p.name, description:p.description||'', status:p.status, is_default:!!p.is_default, effective_from:p.effective_from||'', deduction_mode:p.deduction_mode||'LOSS_OF_PAY', buffer_days:Number(p.buffer_days||0), reasons:p.reasons||[], rules, is_active:p.is_active!==false, created_at:p.created_at, updated_at:p.updated_at };
  };
  const resolveOrg = async (c) => {
    const ctx = await resolveTrustedOrganization(c);
    if (ctx.ok) return ctx.organizationId;
    const raw = c.req.header('x-org-id')||c.req.header('x-organization-id')||c.req.header('organizationId')||c.req.header('organization_id')||c.req.query('organization_id')||c.get('organizationId')||'';
    const orgId = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (/^[0-9a-fA-F]{24}$/.test(orgId) && (c.get('adminId') || c.get('employeeId'))) return orgId;
    console.error('[penalization-fallback] org resolve failed', {status:ctx.status,error:ctx.error,raw:orgId,admin:!!c.get('adminId')});
    return null;
  };
  const mapErr = (e) => { const msg=String(e?.message||''); const clean=msg.replace(/^\d+ [A-Z_]+: /,''); if(msg.includes('NOT_FOUND')||msg.includes('not found')) return {status:404,body:{error:clean}}; if(msg.includes('INVALID_ARGUMENT')||msg.includes('Invalid ')) return {status:400,body:{error:clean}}; if(msg.includes('ALREADY_EXISTS')||msg.includes('overlaps')) return {status:409,body:{error:clean}}; return {status:500,body:{error:clean||msg}}; };
  const handleList = async (c) => {
    try { const orgId = await resolveOrg(c); if(!orgId) return c.json({error:'Valid organization context required'},400); const resp = await grpcCall('ListPenalizationPolicies',{organization_id:orgId}); return c.json({policies:(resp?.policies||[]).map(p=>toPolicy({policy:p})).filter(Boolean), success:true}); }
    catch(e){ const m=mapErr(e); return c.json(m.body,m.status); }
  };
  const handleGet = async (c) => {
    try { const orgId = await resolveOrg(c); if(!orgId) return c.json({error:'Valid organization context required'},400); const resp = await grpcCall('GetPenalizationPolicy',{policy_id:c.req.param('id'), organization_id:orgId}); return c.json({policy:toPolicy(resp), success:true}); }
    catch(e){ const m=mapErr(e); return c.json(m.body,m.status); }
  };
  const handleCreate = async (c) => {
    try { const orgId = await resolveOrg(c); if(!orgId) return c.json({error:'Valid organization context required'},400); const body=await c.req.json().catch(()=>({})); const resp=await grpcCall('CreatePenalizationPolicy',{organization_id:orgId, ...body, effective_from:body.effective_from||'', rules_json:JSON.stringify(body.rules||{})}); return c.json({policy:toPolicy(resp),message:resp?.message,success:true},201); }
    catch(e){ const m=mapErr(e); return c.json(m.body,m.status); }
  };
  const handleUpdate = async (c) => {
    try { const orgId = await resolveOrg(c); if(!orgId) return c.json({error:'Valid organization context required'},400); const body=await c.req.json().catch(()=>({})); const resp=await grpcCall('UpdatePenalizationPolicy',{policy_id:c.req.param('id'), organization_id:orgId, ...body, effective_from:body.effective_from||'', rules_json:JSON.stringify(body.rules||{})}); return c.json({policy:toPolicy(resp),message:resp?.message,success:true}); }
    catch(e){ const m=mapErr(e); return c.json(m.body,m.status); }
  };
  const handleDelete = async (c) => {
    try { const orgId = await resolveOrg(c); if(!orgId) return c.json({error:'Valid organization context required'},400); const resp=await grpcCall('ArchivePenalizationPolicy',{policy_id:c.req.param('id'), organization_id:orgId}); return c.json({policy:toPolicy(resp),message:resp?.message,success:true}); }
    catch(e){ const m=mapErr(e); return c.json(m.body,m.status); }
  };
  const handlePenalties = async (c) => {
    try {
      const orgId = await resolveOrg(c); if(!orgId) return c.json({error:'Valid organization context required'},400);
      const q=c.req.query(); const page=Math.max(1,parseInt(q.page||'1',10)); const pageSize=Math.min(100,Math.max(1,parseInt(q.pageSize||'10',10)));
      const search=String(q.search||'').trim().toLowerCase(); const statusFilter=String(q.status||'PENALISED').toUpperCase();
      const discrepancies=String(q.discrepancy||'').split(',').map(s=>s.trim()).filter(Boolean);
      const departments=String(q.department||'').split(',').map(s=>s.trim()).filter(Boolean);
      const locations=String(q.location||'').split(',').map(s=>s.trim()).filter(Boolean);
      const from=q.from?new Date(q.from+'T00:00:00'):null; const to=q.to?new Date(q.to+'T23:59:59.999'):null;
      const localDayKey=(d)=>{ const x=new Date(d); return `${x.getFullYear()}-${String(x.getMonth()+1).padStart(2,'0')}-${String(x.getDate()).padStart(2,'0')}`; };
      const sortRaw=String(q.sort||'incidentDate:desc'); const sort=sortRaw.includes(':')?sortRaw.replace(':','_'):sortRaw;
      const dateWhere={}; if(from||to){ dateWhere.date={}; if(from) dateWhere.date.gte=from; if(to) dateWhere.date.lte=to; }
      // Regularisations in the window (small buffer: reg.date can differ from attendance.date)
      const regWindow={}; if(from) regWindow.gte=new Date(from.getTime()-7*86400000); if(to) regWindow.lte=new Date(to.getTime()+7*86400000);
      const regsInRange=await prisma.attendanceRegularisation.findMany({where:{organizationId:orgId,deletedAt:null,...(from||to?{date:regWindow}:{})},select:{id:true,attendanceId:true,employeeId:true,date:true,status:true,type:true,createdAt:true}});
      let statusWhere;
      if(statusFilter==='REGULARISED'){
        const approvedIds=[...new Set(regsInRange.filter(r=>r.status==='APPROVED'&&r.attendanceId).map(r=>r.attendanceId))];
        statusWhere={OR:[{status:'REGULARISED'},...(approvedIds.length?[{id:{in:approvedIds}}]:[])]};
      }else if(statusFilter==='CANCELLED'){
        const rejectedIds=[...new Set(regsInRange.filter(r=>(r.status==='REJECTED'||r.status==='CANCELLED')&&r.attendanceId).map(r=>r.attendanceId))];
        statusWhere={id:{in:rejectedIds}};
      }else if(statusFilter==='ALL'||!statusFilter){
        const approvedIds=[...new Set(regsInRange.filter(r=>r.status==='APPROVED'&&r.attendanceId).map(r=>r.attendanceId))];
        const rejectedIds=[...new Set(regsInRange.filter(r=>(r.status==='REJECTED'||r.status==='CANCELLED')&&r.attendanceId).map(r=>r.attendanceId))];
        statusWhere={OR:[{isPenalized:true},{status:'REGULARISED'},{status:{notIn:['HOLIDAY','WEEKLY_OFF','LEAVE']},OR:[{checkIn:null},{checkOut:null},{missingClockOut:true}]},...(approvedIds.length?[{id:{in:approvedIds}}]:[]),...(rejectedIds.length?[{id:{in:rejectedIds}}]:[])]};
      }else{
        statusWhere={OR:[{isPenalized:true},{status:{notIn:['HOLIDAY','WEEKLY_OFF','LEAVE']},OR:[{checkIn:null},{checkOut:null},{missingClockOut:true}]}]};
      }
      const where={organizationId:orgId,deletedAt:null,...dateWhere,...statusWhere};
      const atts=await prisma.attendance.findMany({where, include:{employee:{select:{id:true,employeeCode:true,fullName:true,firstName:true,lastName:true,locationId:true,designation:{select:{name:true}},location:{select:{name:true,city:true}},departmentAssignments:{where:{deletedAt:null},include:{department:{select:{name:true,parent:{select:{name:true}}}}}}}}}, orderBy:{date:'desc'}, take:500});
      const attIds=atts.map(a=>a.id); const empIds=[...new Set(atts.map(a=>a.employeeId))];
      const regs=await prisma.attendanceRegularisation.findMany({where:{organizationId:orgId,deletedAt:null,OR:[{attendanceId:{in:attIds}},{employeeId:{in:empIds}}]}, select:{id:true,attendanceId:true,employeeId:true,date:true,status:true,type:true,createdAt:true}});
      const regByAtt=new Map(); const pendingByEmpDate=new Set();
      for(const r of regs){ if(r.attendanceId){ const prev=regByAtt.get(r.attendanceId); const rCancel=r.status==='REJECTED'||r.status==='CANCELLED'; const pCancel=prev&&(prev.status==='REJECTED'||prev.status==='CANCELLED'); if(!prev||rCancel||(!pCancel&&new Date(r.createdAt)>new Date(prev.createdAt))) regByAtt.set(r.attendanceId,r); } if(r.status==='PENDING') pendingByEmpDate.add(`${r.employeeId}::${localDayKey(r.date)}`); }
      const discrepancyFrom=(a)=>{ const reason=String(a.penaltyReason||'').toUpperCase(); if(reason.includes('NO_ATTENDANCE')||a.status==='ABSENT') return 'No attendance'; if(a.missingClockOut||(a.checkIn&&!a.checkOut)||(!a.checkIn&&a.checkOut)) return 'Missing attendance logs'; if(reason.includes('LATE')||a.status==='LATE') return 'Late arrival'; if(reason.includes('EARLY')) return 'Early leaving'; if(reason.includes('WORK_HOURS')||reason.includes('SHORTAGE')||a.status==='HALF_DAY') return 'Work hours shortage'; if(reason.includes('MISSING')) return 'Missing attendance logs'; return a.penaltyReason?String(a.penaltyReason).replace(/_/g,' ').toLowerCase().replace(/\w/g,c=>c.toUpperCase()):'No attendance'; };
      const statusFrom=(a)=>{ const r=regByAtt.get(a.id); if(r?.status==='REJECTED'||r?.status==='CANCELLED') return 'Cancelled'; if(r?.status==='APPROVED'||a.status==='REGULARISED') return 'Regularised'; return 'Penalised'; };
      let rows=atts.map(a=>{ const emp=a.employee||{}; const dept=emp.departmentAssignments?.[0]?.department; const deptPath=dept?.parent?.name?`${dept.parent.name} / ${dept.name}`:(dept?.name||''); const incidentDate=a.date?localDayKey(a.date):''; const r=regByAtt.get(a.id); return {id:a.id, employeeId:emp.employeeCode||a.employeeId, employeeDbId:a.employeeId, employeeName:emp.fullName||[emp.firstName,emp.lastName].filter(Boolean).join(' '), designation:emp.designation?.name||'', incidentDate, penalizedOn:incidentDate, status:statusFrom(a), location:emp.location?.name||emp.location?.city||'', department:deptPath, discrepancy:discrepancyFrom(a), hasPendingRegularisation: pendingByEmpDate.has(`${a.employeeId}::${incidentDate}`)||r?.status==='PENDING'}; }).filter(r=>{
        if(statusFilter && statusFilter!=='ALL' && r.status.toUpperCase()!==statusFilter) return false;
        if(discrepancies.length && !discrepancies.includes(r.discrepancy)) return false;
        if(departments.length){ const d=String(r.department||'').toLowerCase().trim(); if(!d) return false; if(!departments.some(x=>{const v=String(x||'').toLowerCase().trim(); return v && (d===v || d.startsWith(v+' / '));})) return false; }
        if(locations.length){ const l=String(r.location||'').toLowerCase().trim(); if(!l) return false; if(!locations.some(x=>{const v=String(x||'').toLowerCase().trim(); return v && (l===v || l.includes(v) || v.includes(l));})) return false; }
        if(search){ const hay=`${r.employeeId} ${r.employeeName}`.toLowerCase(); if(!hay.includes(search)) return false; }
        if(r.status==='Regularised' && statusFilter==='PENALISED') return false;
        if(r.hasPendingRegularisation && statusFilter==='PENALISED') return false;
        return true;
      });
      const dir=sort.endsWith('_asc')?1:-1; const key=sort.replace(/_asc|_desc/g,'');
      const keyMap={incident_date:'incidentDate',penalized_on:'penalizedOn',employee_name:'employeeName',employee_id:'employeeId',department:'department',location:'location'};
      const k=keyMap[key]||'incidentDate';
      rows.sort((a,b)=>{ const va=String(a[k]||'').toLowerCase(); const vb=String(b[k]||'').toLowerCase(); return va===vb?0:(va>vb?dir:-dir); });
      const total=rows.length; return c.json({rows:rows.slice((page-1)*pageSize,page*pageSize), total, page, pageSize});
    } catch(e){ console.error('[penalties-fallback] GET error', e?.stack||e); return c.json({error:e?.message||'Failed to list penalties'},500); }
  };
  app.get('/attendance/penalties', handlePenalties);
  app.post('/attendance/penalties/regularize', async (c)=>{ try{ const orgId=await resolveOrg(c); if(!orgId) return c.json({error:'Valid organization context required'},400); const adminId=c.get('adminId')||c.get('employeeId')||''; const body=await c.req.json().catch(()=>({})); const ids=Array.isArray(body.penaltyIds)?body.penaltyIds.filter(Boolean):[]; if(!ids.length) return c.json({error:'penaltyIds required'},400); const atts=await prisma.attendance.findMany({where:{id:{in:ids},organizationId:orgId,deletedAt:null}}); let processed=0; for(const att of atts){ const existing=await prisma.attendanceRegularisation.findFirst({where:{attendanceId:att.id,deletedAt:null,status:{in:['PENDING','APPROVED']}}}); if(existing){ if(existing.status==='PENDING'){ await prisma.attendanceRegularisation.update({where:{id:existing.id},data:{status:'APPROVED',updatedBy:adminId||null}}); } } else { await prisma.attendanceRegularisation.create({data:{deletedAt:null,organizationId:orgId,attendanceId:att.id,employeeId:att.employeeId,date:att.date,type:'EXEMPT_PENALTY',note:body.remark||'Regularized by admin from penalties page',status:'APPROVED',isBulkAction:true,createdBy:adminId||att.employeeId,updatedBy:adminId||null,history:[{at:new Date().toISOString(),action:'ADMIN_REGULARIZED',by:adminId,remark:body.remark||''}]}}); } await prisma.attendance.update({where:{id:att.id},data:{status:'REGULARISED',isPenalized:false,penaltyDays:null,penaltyReason:null,penaltyType:null}}); processed++; } return c.json({success:true,processed}); }catch(e){ console.error('[penalties-fallback] regularize',e); return c.json({error:e?.message||'Failed'},500);} });
  app.post('/attendance/penalties/cancel', async (c)=>{ try{ const orgId=await resolveOrg(c); if(!orgId) return c.json({error:'Valid organization context required'},400); const adminId=c.get('adminId')||c.get('employeeId')||''; const body=await c.req.json().catch(()=>({})); const ids=Array.isArray(body.penaltyIds)?body.penaltyIds.filter(Boolean):[]; const reason=String(body.reason||'').trim(); if(!ids.length) return c.json({error:'penaltyIds required'},400); if(!reason) return c.json({error:'reason required'},400); const atts=await prisma.attendance.findMany({where:{id:{in:ids},organizationId:orgId,deletedAt:null}}); let processed=0; for(const att of atts){ await prisma.attendance.update({where:{id:att.id},data:{isPenalized:false,penaltyDays:null,penaltyReason:null,penaltyType:null,status:att.status==='ABSENT'?'ABSENT':att.status}}); await prisma.attendanceRegularisation.create({data:{deletedAt:null,organizationId:orgId,attendanceId:att.id,employeeId:att.employeeId,date:att.date,type:'EXEMPT_PENALTY',note:reason,status:'CANCELLED',cancelledAt:new Date(),cancelledBy:adminId||null,isBulkAction:true,createdBy:adminId||att.employeeId,updatedBy:adminId||null,rejectReason:reason,history:[{at:new Date().toISOString(),action:'ADMIN_CANCELLED_PENALTY',by:adminId,reason}]}}).catch(()=>null); processed++; } return c.json({success:true,processed}); }catch(e){ console.error('[penalties-fallback] cancel',e); return c.json({error:e?.message||'Failed'},500);} });
  app.post('/attendance/penalties/evaluate', async (c)=>{ try{ const orgId=await resolveOrg(c); if(!orgId) return c.json({error:'Valid organization context required'},400); const body=await c.req.json().catch(()=>({})); const resp=await grpcCall('EvaluatePenalization',{organization_id:orgId, employee_id:body.employee_id||'', month:body.month||''}); return c.json({evaluated:resp?.evaluated||0, penalized:resp?.penalized||0, created:resp?.created||0, message:resp?.message, success:!!resp?.success}); }catch(e){ console.error('[penalties-fallback] evaluate',e); return c.json({error:e?.message||'Failed to evaluate penalties'},500);} });

  for (const base of ['/penalization-policies','/attendance/penalization-policies']) {
    app.get(base, handleList);
    app.post(base, handleCreate);
    app.get(`${base}/assignments`, async (c) => {
      try {
        const orgId = await resolveOrg(c); if(!orgId) return c.json({error:'Valid organization context required'},400);
        const page=Math.max(1,parseInt(c.req.query('page')||'1',10)); const limit=Math.min(100,Math.max(1,parseInt(c.req.query('limit')||'10',10)));
        const search=(c.req.query('search')||'').trim(); const departmentId=c.req.query('department_id')||undefined; const locationId=c.req.query('location_id')||undefined; const policyId=c.req.query('policy_id')||undefined;
        const where={organizationId:orgId, deletedAt:null, ...(search?{OR:[{fullName:{contains:search,mode:'insensitive'}},{employeeCode:{contains:search,mode:'insensitive'}},{firstName:{contains:search,mode:'insensitive'}},{lastName:{contains:search,mode:'insensitive'}}]}:{}), ...(locationId?{locationId}:{}), ...(departmentId?{departmentAssignments:{some:{departmentId, deletedAt:null}}}:{}) };
        if(policyId){ const now=new Date(); const assigned=await prisma.penalizationPolicyAssignments.findMany({where:{organizationId:orgId,policyId,deletedAt:null,effectiveFrom:{lte:now},OR:[{effectiveTo:null},{effectiveTo:{gte:now}}]},select:{employeeId:true}}); where.id={in:[...new Set(assigned.map(a=>a.employeeId))]}; }
        const [employees,total,polResp]=await Promise.all([
          prisma.organizationEmployees.findMany({ where, skip:(page-1)*limit, take:limit, include:{ location:{select:{id:true,name:true,city:true,formattedAddress:true,address1:true}}, designation:{select:{name:true}}, organization:{select:{name:true}}, manager:{select:{fullName:true}}, departmentAssignments:{where:{deletedAt:null}, include:{department:{select:{id:true,name:true,parent:{select:{name:true}}}}}} } }),
          prisma.organizationEmployees.count({ where }),
          grpcCall('ListPenalizationPolicies',{organization_id:orgId}).catch(()=>({policies:[]})),
        ]);
        const empIds=employees.map(e=>e.id);
        const now=new Date(); const assignments=empIds.length?await prisma.penalizationPolicyAssignments.findMany({where:{organizationId:orgId,employeeId:{in:empIds},deletedAt:null,effectiveFrom:{lte:now},OR:[{effectiveTo:null},{effectiveTo:{gte:now}}]},include:{policy:{select:{id:true,name:true}}},orderBy:{effectiveFrom:'desc'}}):[];
        const assignMap=new Map(); for(const a of assignments){ if(!assignMap.has(a.employeeId)) assignMap.set(a.employeeId,a); }
        const policies=(polResp?.policies||[]).map(p=>toPolicy({policy:p})).filter(Boolean);
        const fmt=(d)=>d?new Date(d).toISOString().slice(0,10):'';
        const rows=employees.map(emp=>{ const a=assignMap.get(emp.id); const dept=emp.departmentAssignments?.[0]?.department; const deptName=dept?.parent?.name||dept?.name||''; const sub=dept?.parent?.name?dept?.name:''; const loc=emp.location; const locName=String(loc?.name||'').trim(); const locCity=String(loc?.city||'').trim(); const locLabel=locName&&locCity&&locName.toLowerCase()!==locCity.toLowerCase()?`${locName}, ${locCity}`:(locName||locCity); const desig = emp.designation?.name || ''; return {employee_id:emp.id, employee_name:emp.fullName||[emp.firstName,emp.lastName].filter(Boolean).join(' '), employee_number:emp.employeeCode||'', designation:desig, job_title:desig, department: sub&&sub!==deptName?`${deptName} / ${sub}`:deptName, location:locLabel, location_id:emp.locationId||loc?.id||'', business_unit:emp.organization?.name||'', reporting_to:emp.manager?.fullName||'', policy_id:a?.policyId||'', policy_name:a?.policy?.name||'', effective_from:fmt(a?.effectiveFrom), effective_to:fmt(a?.effectiveTo)}; });
        return c.json({rows,total,page,limit,total_pages:Math.max(1,Math.ceil(total/limit)),policies,success:true});
      } catch(e){ const m=mapErr(e); return c.json(m.body,m.status); }
    });
    app.get(`${base}/:id`, handleGet);
    app.put(`${base}/:id`, handleUpdate);
    app.delete(`${base}/:id`, handleDelete);
    app.post(`${base}/:id/assignments/bulk`, async (c) => {
      try { const orgId=await resolveOrg(c); if(!orgId) return c.json({error:'Valid organization context required'},400); const body=await c.req.json().catch(()=>({})); const resp=await grpcCall('BulkAssignPenalizationPolicy',{organization_id:orgId, policy_id:c.req.param('id'), employee_ids:body.employee_ids||[], effective_from:body.effective_from||'', effective_to:body.effective_to||'', dry_run:!!body.dry_run}); return c.json({success:true, ...resp}); }
      catch(e){ const m=mapErr(e); return c.json(m.body,m.status); }
    });
  }
}


/* ------------------------------------------------------------------ */
/* 📁 STATIC FILE SERVER (LOCAL UPLOADS)                              */
/* ------------------------------------------------------------------ */
const uploadsPath = process.env.LOCAL_STORAGE_PATH
    ? path.resolve(process.env.LOCAL_STORAGE_PATH)
    : path.resolve(__dirname, '../../uploads'); // <-- correct path from api-gateway


console.log("📂 Serving local files from:", uploadsPath);

// Serve local files at /uploads/*
app.use(
    '/uploads/*',
    serveStatic({
        root: uploadsPath, // absolute path
        rewriteRequestPath: (path) => path.replace('/uploads', ''),
    })
);


/* ------------------------------------------------------------------ */
/* 🔗 Route Registration (same usage as before)                        */
/* ------------------------------------------------------------------ */

const wrapService = (serviceName) => (def, ...handlers) => {
    const last = handlers.pop();
    try {
        app.openapi(def, ...handlers, withQueue(withServiceMetrics(serviceName, last)));
    } catch (err) {
        console.error(`[gateway] failed to register route for ${serviceName}:`, def?.method, def?.path, err?.message);
    }
};

const wrapSystem = (def, handler) => app.openapi(def, handler);

registerOrganizationRoutes({ openapi: wrapService('organization') });
registerIpNetworkRoutes({ openapi: wrapService('organization_ip_network') });
registerHierarchyRoutes({ openapi: wrapService('hierarchy') });
registerEmployeeCategoryRoutes({ openapi: wrapService('employee_category') });
registerEmployeeRoutes({ openapi: wrapService('employee') });
registerAdminRoutes({ openapi: wrapService('admin') });
registerOrgDepartmentRoutes({ openapi: wrapService('org_department') });
registerOrgDesignationRoutes({ openapi: wrapService('org_designation') });
registerEmployeeDepartmentRoutes({ openapi: wrapService('emp_department') });
registerShiftRoutes({ openapi: wrapService('shift') });
registerShiftAssignmentRoutes({ openapi: wrapService('shift_assignment') });
registerShiftPolicyRoutes({ openapi: wrapService('shift_policy') });
registerWeeklyOffPolicyRoutes({ openapi: wrapService('weekly_off') });
registerWeeklyOffAssignmentRoutes({ openapi: wrapService('weekly_off') });
registerProbationPolicyRoutes({ openapi: wrapService('probation_policy') });
registerPayGradeRoutes({ openapi: wrapService('pay_grade') });
registerNoticePeriodPolicyRoutes({ openapi: wrapService('notice_period_policy') });
registerAttendanceRoutes({ openapi: wrapService('attendance') });
registerAttendanceLogRoutes({ openapi: wrapService('attendance_logs') });
registerTimeTrackingPolicyRoutes({ openapi: wrapService('time_tracking_policy') });
registerPenalizationPolicyRoutes({ openapi: wrapService('time_tracking_policy') });
console.log('[gateway] after penalization routes', app.routes.filter(r=>String(r.path).includes('penalization-policies')).map(r=>r.method+' '+r.path));
registerAttendanceRegularisationRoutes({ openapi: wrapService('attendance_regularisation') });
registerCompOffRoutes({ openapi: wrapService('comp_off') });
registerOnDutyRoutes({ openapi: wrapService('attendance_regularisation') });
registerAttendanceRequestsRoutes({ openapi: wrapService('attendance') });
registerOvertimeRequestsRoutes({ openapi: wrapService('attendance') });
registerApprovalRoutes({ openapi: wrapService('approval') });
registerLeaveTypeRoutes({ openapi: wrapService('leave_type') });
registerLeaveRequestRoutes({ openapi: wrapService('leave_request') });
registerHolidayRoutes({ openapi: wrapService('holidays') });
registerHolidayPolicyRoutes({ openapi: wrapService('holiday_policy') });
registerFinanceRoutes({ openapi: wrapService('finance') });
registerSalaryComponentsRoutes({ openapi: wrapService('salary_component') });
registerSalaryTemplateRoutes({ openapi: wrapService('salary_template') });
registerSalaryRangeRoutes({ openapi: wrapService('salary_range') });
registerSalaryRoutes({ openapi: wrapService('salary') });
registerReportsRoutes({ openapi: wrapService('reports') });
registerStorageRoutes({ openapi: wrapService('storage') });
registerFileRoutes({ openapi: wrapService('storage') });
registerPayslipRoutes({ openapi: wrapService('payslip') });
registerExpenseRoutes({ openapi: wrapService('expense') });
registerPayrollRoutes({ openapi: wrapService('payroll') });
registerBranchRoutes({ openapi: wrapService('branch') });
registerLegalEntityRoutes({ openapi: wrapService('legal_entity') });
registerLocationRoutes({ openapi: wrapService('location') });
registerUsageTypeRoutes({ openapi: wrapService('usage_type') });
registerExpenseCategoryRoutes({ openapi: wrapService('expense_category') });
registerExpensePolicyRoutes({ openapi: wrapService('expense_policy') });
registerEmployeeDocumentRoutes({ openapi: wrapService('employee_document') });
registerEmployeeProfileSelfRoutes({ openapi: wrapService('employee_profile_self') });
registerOrganizationDocumentRoutes({ openapi: wrapService('organization_document') });
registerHealthRoutes({ openapi: wrapSystem });

/* ------------------------------------------------------------------ */
/* 📜 OpenAPI / Swagger                                                */
/* ------------------------------------------------------------------ */
app.get('/doc', (c) => {
  try {
    const doc = app.getOpenAPIDocument({ openapi:'3.1.0', info:{ title:'Jury HRMS API Gateway', version:'1.0.0', description:'REST gateway for Jury HRMS microservices (Organization, etc.)' } });
    return c.json(doc);
  } catch (e) {
    console.error('[gateway] /doc generation failed', e?.stack || e);
    return c.json({ error: e?.message, stack: String(e?.stack||'').split('\n').slice(0,8) }, 500);
  }
});

app.get('/swagger', swaggerUI({ url: '/doc' }));
app.notFound((c) => {
  console.error('[gateway] 404', c.req.method, c.req.path);
  return c.json({ error: 'Not Found', path: c.req.path }, 404);
});
app.onError((err, c) => {
  console.error('[gateway] unhandled', c.req.method, c.req.path, err?.stack || err);
  return c.json({ error: err?.message || 'Internal Server Error' }, 500);
});

// ---- Start Server (HMR-safe) ---- //
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
    const PORT = Number(process.env.GATEWAY_PORT || 50050);

    try {
        serve({
            fetch: app.fetch,
            port: PORT,
            hostname: '0.0.0.0',
        });

        console.log(`🚀 API Gateway running on :${PORT}`);
        console.log(`📘 Swagger Docs → http://localhost:${PORT}/swagger`);
        console.log('[gateway] routes', app.routes.filter(r=>String(r.path).includes('penalt')||String(r.path).includes('regularis')).map(r=>r.method+' '+r.path));
    } catch (err) {
        if (err && err.code === 'EADDRINUSE') {
            console.error(`❌ Port ${PORT} already in use.`);
            console.error(
                'Either stop the old process or set GATEWAY_PORT to a different value.'
            );
        } else {
            console.error('❌ Failed to start server:', err);
        }
    }

    // Graceful shutdown
    for (const sig of ['SIGINT', 'SIGTERM']) {
        process.on(sig, () => {
            console.log('[gateway] shutting down gracefully...');
            process.exit(0);
        });
    }
}