import { z, ZodError } from 'zod';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { grpc } from '@jury-hrms/proto';
import { attendanceClient } from '../grpc/attendance.client.js';
import { resolveTrustedOrganization } from '../utils/organization_context.js';
import { resolveClientIp } from '../utils/client_ip.js';
import { prisma } from '@jury-hrms/db/client.js';

/* ---------------------------------------------------------------------------
 * Phase 1 — gRPC error → HTTP status mapping for punch routes.
 * The attendance service's TTP gate throws PERMISSION_DENIED for every
 * eligibility denial (no policy / no WEB source / webClockIn off / IP
 * allowlist failures), which must surface as 403 — never a generic 500.
 * INVALID_ARGUMENT → 400 (request validation), NOT_FOUND → 404.
 * ------------------------------------------------------------------------- */
const punchGrpcErrorResponse = (error, c) => {
  if (error && error.code === grpc.status.PERMISSION_DENIED) {
    return c.json(
      { error: error.message || 'Forbidden by time tracking policy' },
      403,
    );
  }
  if (error && error.code === grpc.status.INVALID_ARGUMENT) {
    return c.json({ error: error.message || 'Validation failed' }, 400);
  }
  if (error && error.code === grpc.status.NOT_FOUND) {
    return c.json({ error: error.message || 'Not found' }, 404);
  }
  return null;
};

/* ---------------------------------------------------------------------------
 * Biometric device credentials.
 *
 * Devices are provisioned by an org admin and authenticate with a per-device
 * API key sent as `x-device-id` + `x-device-key`. Only a salted SHA-256 hash is
 * stored; the plaintext key is returned exactly once at creation/rotation.
 * The key authenticates the DEVICE only — punch eligibility is still decided
 * by the attendance service's TTP BIO_METRIC gate.
 * ------------------------------------------------------------------------- */
const DEVICE_KEY_PREFIX = 'bdk_';

const hashDeviceKey = (key, salt) =>
    createHash('sha256').update(`${salt}:${key}`).digest('hex');

function deviceKeyMatches(key, device) {
    if (typeof key !== 'string' || !device?.apiKeySalt || !device?.apiKeyHash) {
        return false;
    }
    const supplied = Buffer.from(hashDeviceKey(key, device.apiKeySalt), 'hex');
    const stored = Buffer.from(device.apiKeyHash, 'hex');
    return supplied.length === stored.length && timingSafeEqual(supplied, stored);
}

const publicDevice = (device) => ({
    id: device.id,
    device_id: device.deviceId,
    name: device.name,
    is_active: device.isActive,
    last_seen_at: device.lastSeenAt,
    created_at: device.createdAt,
});

/** Shared bridge to the existing punch RPCs. The source is always BIO_METRIC;
 *  all status/metrics/idempotency logic stays in the attendance service. */
function callBiometricPunchRpc({ employeeId, punchType, punchTime, deviceId, deviceName, ipAddress }) {
    const punch = {
        employee_id: employeeId,
        ip_address: ipAddress ?? '',
        source: 'BIO_METRIC',
        device_id: deviceId,
        device_name: deviceName,
        ...(punchTime !== undefined && punchTime !== null && punchTime !== ""
          ? { punch_time: String(punchTime) }
          : {}),
    };
    const isCheckIn = punchType === 'CHECK_IN' || punchType === 'IN';
    return new Promise((resolve, reject) => {
        const rpc = isCheckIn ? attendanceClient.CheckIn : attendanceClient.CheckOut;
        rpc(punch, (err, res) => (err ? reject(err) : resolve(res)));
    });
}

async function authenticateBiometricDevice(c) {
    const deviceId = c.req.header('x-device-id');
    const apiKey = c.req.header('x-device-key');
    if (!deviceId || !apiKey) {
        return { ok: false, status: 401, error: 'Missing biometric device credentials' };
    }
    const device = await prisma.biometricDevice.findFirst({
        where: { deviceId: deviceId.trim(), deletedAt: null },
    });
    if (!device || !device.isActive || !deviceKeyMatches(apiKey.trim(), device)) {
        return { ok: false, status: 401, error: 'Invalid biometric device credentials' };
    }
    return { ok: true, device };
}

/* ---------------------------------------------------------------------------
 * Phase 4A′ — trusted identity for employee-facing attendance routes.
 *   Employee tokens: identity is ALWAYS c.get('employeeId'); a body/query
 *     employee_id can never override it (mirrors resolveViewGuard in
 *     timeTrackingPolicy.routes.js). A mismatching requested id is rejected
 *     (403), never silently coerced.
 *   Admin tokens: organization-scoped read/write on a target employee that is
 *     verified to belong to the trusted organization before anything is
 *     forwarded downstream.
 * resolveTrustedOrganization also rejects missing/deleted employee principals
 * (403), so an incomplete authenticated context never reaches the service.
 * The downstream gRPC contracts have no organization_id field; org isolation
 * is enforced here (target employee proven in-org) and again in the service,
 * which derives organizationId from the employee's own record.
 * ------------------------------------------------------------------------- */
const resolveAttendanceIdentity = async (c, requestedEmployeeId) => {
  const orgCtx = await resolveTrustedOrganization(c);
  if (!orgCtx.ok) return orgCtx;

  if (orgCtx.principal === 'employee') {
    if (requestedEmployeeId && requestedEmployeeId !== c.get('employeeId')) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: employees may only access their own attendance',
      };
    }
    return {
      ok: true,
      organizationId: orgCtx.organizationId,
      employeeId: c.get('employeeId'),
    };
  }

  // Admin principal: the target employee must exist inside the trusted org.
  const target = await prisma.organizationEmployees.findFirst({
    where: {
      id: requestedEmployeeId,
      organizationId: orgCtx.organizationId,
      deletedAt: null,
    },
    select: { id: true },
  });
  if (!target) {
    return {
      ok: false,
      status: 403,
      error: 'Forbidden: employee not found in your organization',
    };
  }
  return {
    ok: true,
    organizationId: orgCtx.organizationId,
    employeeId: requestedEmployeeId,
  };
};

export default function registerAttendanceRoutes({ openapi }) {
  /* ---------------------------
     Schemas
  --------------------------- */

  const checkInSchema = z
    .object({
      employee_id: z.string(),
      ip_address: z.string().optional(),
      latitude: z.number().optional().nullable(),
      longitude: z.number().optional().nullable(),
      source: z.string().optional(),
    })
    .strict();

  const checkOutSchema = checkInSchema; // same fields

  /* Biometric device punch + provisioning schemas. The organization for
     provisioning is resolved from x-org-id (never from the request body). */
  const punchTypeSchema = z.enum(['CHECK_IN', 'CHECK_OUT', 'IN', 'OUT']);
  const biometricPunchSchema = z
    .object({
      employee_code: z.string().trim().min(1).optional(),
      employee_id: z.string().regex(/^[0-9a-fA-F]{24}$/).optional(),
      punch_type: punchTypeSchema.optional(),
      punch_time: z.union([z.string(), z.number()]).optional(),
      // camelCase aliases for device integrations that do not use snake_case
      employeeCode: z.string().trim().min(1).optional(),
      employeeId: z.string().regex(/^[0-9a-fA-F]{24}$/).optional(),
      punchType: punchTypeSchema.optional(),
      punchTime: z.union([z.string(), z.number()]).optional(),
    })
    .strict();

  /** Biometric punch triggered from the admin/employee console (no physical
   *  device key): the caller is authenticated by its normal JWT and the punch
   *  is recorded with source BIO_METRIC and a MANUAL_CONSOLE device label. */
  const biometricManualPunchSchema = z
    .object({
      employee_id: z.string().regex(/^[0-9a-fA-F]{24}$/).optional(),
      punch_type: punchTypeSchema,
      punch_time: z.union([z.string(), z.number()]).optional(),
    })
    .strict();

  const biometricDeviceCreateSchema = z
    .object({
      name: z.string().trim().min(1).max(120),
      device_id: z.string().trim().min(1).max(120),
    })
    .strict();

  const recomputeSchema = z
    .object({
      employee_id: z.string(),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be yyyy-mm-dd')
        .optional(),
    })
    .strict();

  const createAttendanceSchema = z
    .object({
      organization_id: z.string(),
      employee_id: z.string(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be yyyy-mm-dd'),
      check_in: z.string().optional(),
      check_out: z.string().optional(),
      location: z
        .object({
          latitude: z.number(),
          longitude: z.number(),
        })
        .optional(),
      gross_hours: z.number().optional(),
      effective_hours: z.number().optional(),
      late_arrival_minutes: z.number().int().optional(),
      status: z
        .enum(['PRESENT', 'ABSENT', 'HALF_DAY', 'HOLIDAY', 'LATE', 'PENDING'])
        .optional(),
      is_holiday: z.boolean().optional(),
      notes: z.string().optional(),
      mode: z.enum(['OFFICE', 'REMOTE', 'HYBRID']).optional(),
    })
    .strict();

  const orgAttendanceReportQuerySchema = z.object({
    organization_id: z.string(),

    // Optional filters
    department_id: z.string().optional(),
    designation_id: z.string().optional(),
    employee_id: z.string().optional(),

    start_date: z.string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "start_date must be YYYY-MM-DD")
      .optional(),

    end_date: z.string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "end_date must be YYYY-MM-DD")
      .optional(),
  });

  const attendanceObjectSchema = z.object({
    id: z.string(),
    organization_id: z.string(),
    employee_id: z.string(),
    date: z.string(),
    check_in: z.string().optional(),
    check_out: z.string().optional(),
    gross_hours: z.number(),
    effective_hours: z.number(),
    late_arrival_minutes: z.number(),
    status: z.string(),
  });

  const listAttendanceQuerySchema = z.object({
    employee_id: z.string(),
    month: z
      .string()
      .regex(/^\d{4}-\d{2}$/, 'month must be YYYY-MM'),
  });

  /* AttendancePolicy schemas */

  const attendancePolicyCreateSchema = z
    .object({
      organization_id: z.string(),
      name: z.string().min(2),
      grace_minutes: z.number().int().min(0).optional(),
      half_day_minutes: z.number().int().min(0).optional(),
      full_day_minutes: z.number().int().min(0).optional(),
      allow_geo_checkin: z.boolean().optional(),
      allow_outside_geo: z.boolean().optional(),
      auto_mark_absent: z.boolean().optional(),
      checkin_buffer_min: z.number().int().min(0).optional(),
      checkout_buffer_min: z.number().int().min(0).optional(),
      rounding_strategy: z.string().optional(),
      overtime_allowed: z.boolean().optional(),
      min_overtime_minutes: z.number().int().min(0).optional(),
      allow_regularisation: z.boolean().optional(),
      regularisation_mode: z.enum(['ADJUST_LOGS', 'EXEMPT_PENALTY', 'BOTH']).optional(),
      max_regularisation_requests: z.number().int().min(0).nullable().optional(),
      regularisation_period: z.enum(['MONTHLY', 'WEEKLY', 'YEARLY']).optional(),
      regularisation_window_days: z.number().int().min(0).nullable().optional(),
    })
    .strict();

  const attendancePolicyResponseSchema = z.object({
    id: z.string(),
    organization_id: z.string(),
    name: z.string(),
    grace_minutes: z.number(),
    half_day_minutes: z.number(),
    full_day_minutes: z.number(),
    allow_geo_checkin: z.boolean(),
    allow_outside_geo: z.boolean(),
    auto_mark_absent: z.boolean(),
    checkin_buffer_min: z.number(),
    checkout_buffer_min: z.number(),
    rounding_strategy: z.string(),
    overtime_allowed: z.boolean(),
    min_overtime_minutes: z.number(),
    allow_regularisation: z.boolean().optional(),
    regularisation_mode: z.string().optional(),
    max_regularisation_requests: z.number().nullable().optional(),
    regularisation_period: z.string().optional(),
    regularisation_window_days: z.number().nullable().optional(),
    is_active: z.boolean().optional(),
    isActive: z.boolean().optional(),
  });

  /* NetworkPolicy schemas */

  const networkPolicyCreateSchema = z
    .object({
      organization_id: z.string(),
      name: z.string().min(2),
      enforce_on: z
        .enum(['ATTENDANCE', 'LOGIN', 'BOTH'])
        .default('ATTENDANCE')
        .optional(),
      allowed_ips: z.array(z.string()).optional(),
    })
    .strict();

  const networkPolicyResponseSchema = z.object({
    id: z.string(),
    organization_id: z.string(),
    name: z.string(),
    enforce_on: z.string(),
    allowed_ips: z.array(z.string()),
  });

  /* GeoFence schemas */

  const geoFenceCreateSchema = z
    .object({
      organization_id: z.string(),
      name: z.string().min(2),
      latitude: z.number(),
      longitude: z.number(),
      radius_meters: z.number().int().positive(),
    })
    .strict();

  const geoFenceResponseSchema = z.object({
    id: z.string(),
    organization_id: z.string(),
    name: z.string(),
    latitude: z.number(),
    longitude: z.number(),
    radius_meters: z.number(),
  });

  /* ============================================================
     ROUTES
  ============================================================ */

  // ------------------ Check-In ------------------
  openapi(
    {
      method: 'post',
      path: '/attendance/check-in',
      tags: ['Attendance'],
      summary: 'Employee check-in',
      request: {
        body: {
          content: {
            'application/json': {
              schema: checkInSchema,
            },
          },
        },
      },
      responses: {
        200: {
          description: 'Check-in successful',
          content: {
            'application/json': {
              schema: attendanceObjectSchema,
            },
          },
        },
        400: { description: 'Validation / policy error' },
        403: { description: 'Time tracking policy denied the punch' },
      },
    },
    async (c) => {
      try {
        const body = checkInSchema.parse(await c.req.json());

        // Phase 4A′: clock-in is employee-self-only (no supported admin
        // punch-on-behalf workflow exists — all portal clock-in components
        // run under employee tokens). Identity always comes from the token.
        if (c.get('tokenScope') !== 'employee') {
          return c.json(
            { error: 'Forbidden: clock-in is available to authenticated employees only' },
            403,
          );
        }
        const identity = await resolveAttendanceIdentity(c, body.employee_id);
        if (!identity.ok) {
          return c.json({ error: identity.error }, identity.status);
        }
        body.employee_id = identity.employeeId;

        // Phase 1 — server-controlled client IP (anti-spoof). Any
        // client-supplied ip_address is DISCARDED and replaced with the
        // gateway-resolved transport address (Phase 3A resolveClientIp:
        // socket peer; forwarded headers are consulted only when
        // TRUSTED_PROXY_HOPS explicitly configures a trusted proxy chain).
        // The attendance service enforces the TTP IP allowlist against this
        // value, so an external client can never override it via the body
        // or via an untrusted X-Forwarded-For / X-Real-IP header.
        body.ip_address = resolveClientIp(c) ?? '';

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.CheckIn(body, (err, res) => {
            if (err) return reject(err);
            resolve(res);
          });
        });

        return c.json(resp, 200);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json(
            {
              error: 'Validation failed',
              details: error.errors.map((e) => ({
                field: e.path.join('.'),
                message: e.message,
              })),
            },
            400,
          );
        }

        const mapped = punchGrpcErrorResponse(error, c);
        if (mapped) return mapped;

        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  const orgMonthlyAttendanceQuerySchema = z.object({
    organization_id: z.string(),
    month: z.string().regex(/^\d{4}-\d{2}$/, "month must be YYYY-MM"),
  });

  /* ============================================================
    Organization Day-wise Monthly Attendance
 ============================================================ */

  openapi(
    {
      method: 'get',
      path: '/attendance/organization-monthly',
      tags: ['Attendance'],
      summary: 'Day-wise attendance of ALL employees in an organization for a month',
      request: {
        query: orgMonthlyAttendanceQuerySchema,
      },
      responses: {
        200: {
          description: 'Organizational attendance grouped by day',
          content: {
            'application/json': {
              schema: z.object({
                days: z.array(
                  z.object({
                    date: z.string(),
                    raw_date: z.string(),
                    attendance: z.array(attendanceObjectSchema),
                  })
                ),
                success: z.boolean(),
                message: z.string(),
              }),
            },
          },
        },
        400: { description: 'Validation failed' },
      },
    },
    async (c) => {
      try {
        const query = c.req.valid('query');

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.ListOrganizationAttendanceByMonth(
            {
              organization_id: query.organization_id,
              month: query.month,
            },
            (err, res) => {
              if (err) return reject(err);
              resolve(res);
            }
          );
        });

        return c.json(resp, 200);
      } catch (error) {
        console.error('[organization-monthly-attendance route]', error);
        return c.json(
          { error: error.message || 'Internal server error' },
          500
        );
      }
    }
  );

  // ------------------ Check-Out ------------------
  openapi(
    {
      method: 'post',
      path: '/attendance/check-out',
      tags: ['Attendance'],
      summary: 'Employee check-out',
      request: {
        body: {
          content: {
            'application/json': {
              schema: checkOutSchema,
            },
          },
        },
      },
      responses: {
        200: {
          description: 'Check-out successful',
          content: {
            'application/json': {
              schema: attendanceObjectSchema,
            },
          },
        },
        400: { description: 'Validation / policy error' },
        403: { description: 'Time tracking policy denied the punch' },
      },
    },
    async (c) => {
      try {
        const body = checkOutSchema.parse(await c.req.json());

        // Phase 4A′: employee-self-only, token-derived identity (same as check-in).
        if (c.get('tokenScope') !== 'employee') {
          return c.json(
            { error: 'Forbidden: clock-out is available to authenticated employees only' },
            403,
          );
        }
        const identity = await resolveAttendanceIdentity(c, body.employee_id);
        if (!identity.ok) {
          return c.json({ error: identity.error }, identity.status);
        }
        body.employee_id = identity.employeeId;

        // Phase 1 — same server-controlled client IP stamping as check-in
        // (clock-out is governed by the identical TTP IP allowlist gate).
        body.ip_address = resolveClientIp(c) ?? '';

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.CheckOut(body, (err, res) => {
            if (err) return reject(err);
            resolve(res);
          });
        });

        return c.json(resp, 200);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json(
            {
              error: 'Validation failed',
              details: error.errors.map((e) => ({
                field: e.path.join('.'),
                message: e.message,
              })),
            },
            400,
          );
        }

        const mapped = punchGrpcErrorResponse(error, c);
        if (mapped) return mapped;

        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  /* ============================================================
     BIOMETRIC PUNCH (device-authenticated, no employee JWT)
     POST /attendance/biometric/punch
       headers: x-device-id, x-device-key
       body: { employee_code | employee_id, punch_type, punch_time? }
     Eligibility is enforced downstream by the TTP BIO_METRIC source gate.
  ============================================================ */
  openapi(
    {
      method: 'post',
      path: '/attendance/biometric/punch',
      tags: ['Attendance'],
      summary: 'Biometric check-in/out from a registered device',
      request: {
        body: {
          content: { 'application/json': { schema: biometricPunchSchema } },
        },
      },
      responses: {
        200: { description: 'Punch recorded (or idempotent no-op)' },
        400: { description: 'Validation failed' },
        401: { description: 'Invalid device credentials' },
        403: { description: 'Time tracking policy denied the punch' },
        404: { description: 'Employee or open session not found' },
      },
    },
    async (c) => {
      try {
        const raw = biometricPunchSchema.parse(await c.req.json());
        const body = {
          employee_code: raw.employee_code ?? raw.employeeCode,
          employee_id: raw.employee_id ?? raw.employeeId,
          punch_type: raw.punch_type ?? raw.punchType,
          punch_time: raw.punch_time ?? raw.punchTime,
        };
        if (!body.employee_code && !body.employee_id) {
          return c.json(
            { error: 'employee_code or employee_id is required' },
            400,
          );
        }
        if (!body.punch_type) {
          return c.json({ error: 'punch_type is required' }, 400);
        }

        const auth = await authenticateBiometricDevice(c);
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const device = auth.device;

        // Employee resolution is ALWAYS scoped to the device's own
        // organization — a device can never punch for a foreign tenant.
        const employees = await prisma.organizationEmployees.findMany({
          where: {
            organizationId: device.organizationId,
            deletedAt: null,
            ...(body.employee_id
              ? { id: body.employee_id }
              : { employeeCode: body.employee_code }),
          },
          select: { id: true },
          take: 2,
        });
        if (employees.length === 0) {
          return c.json(
            { error: 'Employee not found in this device organization' },
            404,
          );
        }
        if (employees.length > 1) {
          return c.json(
            { error: 'employee_code is ambiguous in this organization' },
            409,
          );
        }

        const resp = await callBiometricPunchRpc({
          employeeId: employees[0].id,
          punchType: body.punch_type,
          punchTime: body.punch_time,
          deviceId: device.deviceId,
          deviceName: device.name,
          ipAddress: resolveClientIp(c),
        });

        // lastSeenAt is telemetry only: never fail an otherwise valid punch.
        try {
          await prisma.biometricDevice.update({
            where: { id: device.id },
            data: { lastSeenAt: new Date() },
          });
        } catch (err) {
          console.error('[biometric-punch] lastSeenAt update failed', err);
        }

        return c.json(resp, 200);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json(
            {
              error: 'Validation failed',
              details: error.errors.map((e) => ({
                field: e.path.join('.'),
                message: e.message,
              })),
            },
            400,
          );
        }
        const mapped = punchGrpcErrorResponse(error, c);
        if (mapped) return mapped;
        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  /* ============================================================
     MANUAL BIOMETRIC PUNCH (JWT authenticated console action)
     POST /attendance/biometric/manual-punch
       body: { employee_id?, punch_type, punch_time? }
     Employees may only punch themselves; admins may punch an employee
     verified inside their trusted organization.
  ============================================================ */
  openapi(
    {
      method: 'post',
      path: '/attendance/biometric/manual-punch',
      tags: ['Attendance'],
      summary: 'Record a biometric punch from the console (no physical device)',
      request: {
        body: {
          content: { 'application/json': { schema: biometricManualPunchSchema } },
        },
      },
      responses: {
        200: { description: 'Punch recorded (or idempotent no-op)' },
        400: { description: 'Validation failed' },
        403: { description: 'Forbidden / time tracking policy denied the punch' },
        404: { description: 'Employee or open session not found' },
      },
    },
    async (c) => {
      try {
        const body = biometricManualPunchSchema.parse(await c.req.json());
        const org = await resolveTrustedOrganization(c);
        if (!org.ok) return c.json({ error: org.error }, org.status);

        // An admin must name the target employee; otherwise the org-scoped
        // lookup could resolve an arbitrary first employee in the organization.
        if (c.get('tokenScope') !== 'employee' && !body.employee_id) {
          return c.json(
            { error: 'employee_id is required for admin punches' },
            400,
          );
        }
        const identity = await resolveAttendanceIdentity(c, body.employee_id);
        if (!identity.ok) {
          return c.json({ error: identity.error }, identity.status);
        }

        const resp = await callBiometricPunchRpc({
          employeeId: identity.employeeId,
          punchType: body.punch_type,
          punchTime: body.punch_time,
          deviceId: 'MANUAL_CONSOLE',
          deviceName: 'Manual Biometric Console',
          ipAddress: resolveClientIp(c),
        });
        return c.json(resp, 200);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json(
            {
              error: 'Validation failed',
              details: error.errors.map((e) => ({
                field: e.path.join('.'),
                message: e.message,
              })),
            },
            400,
          );
        }
        const mapped = punchGrpcErrorResponse(error, c);
        if (mapped) return mapped;
        return c.json({ error: error.message || 'Internal server error' }, 500);
      }
    },
  );

  /* ============================================================
     BIOMETRIC DEVICE PROVISIONING (org admin, JWT protected)
  ============================================================ */
  openapi(
    {
      method: 'post',
      path: '/attendance/biometric/devices',
      tags: ['Attendance'],
      summary: 'Register a biometric device (returns API key once)',
      request: {
        body: {
          content: { 'application/json': { schema: biometricDeviceCreateSchema } },
        },
      },
      responses: { 201: { description: 'Device registered' }, 400: {}, 403: {}, 409: {} },
    },
    async (c) => {
      try {
        const body = biometricDeviceCreateSchema.parse(await c.req.json());
        const org = await resolveTrustedOrganization(c);
        if (!org.ok) return c.json({ error: org.error }, org.status);

        const apiKey = DEVICE_KEY_PREFIX + randomBytes(24).toString('hex');
        const salt = randomBytes(16).toString('hex');
        const device = await prisma.biometricDevice.create({
          data: {
            organizationId: org.organizationId,
            deviceId: body.device_id,
            name: body.name,
            apiKeySalt: salt,
            apiKeyHash: hashDeviceKey(apiKey, salt),
            deletedAt: null,
          },
        });
        return c.json({ device: publicDevice(device), api_key: apiKey }, 201);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json({ error: 'Validation failed', details: error.errors }, 400);
        }
        if (error?.code === 'P2002') {
          return c.json({ error: 'device_id is already registered' }, 409);
        }
        return c.json({ error: error.message || 'Internal server error' }, 500);
      }
    },
  );

  openapi(
    {
      method: 'get',
      path: '/attendance/biometric/devices',
      tags: ['Attendance'],
      summary: 'List biometric devices of the organization',
      responses: { 200: { description: 'Device list' }, 403: {} },
    },
    async (c) => {
      try {
        const org = await resolveTrustedOrganization(c);
        if (!org.ok) return c.json({ error: org.error }, org.status);
        const devices = await prisma.biometricDevice.findMany({
          where: { organizationId: org.organizationId, deletedAt: null },
          orderBy: { createdAt: 'desc' },
        });
        return c.json({ devices: devices.map(publicDevice) }, 200);
      } catch (error) {
        return c.json({ error: error.message || 'Internal server error' }, 500);
      }
    },
  );

  openapi(
    {
      method: 'post',
      path: '/attendance/biometric/devices/{id}/rotate',
      tags: ['Attendance'],
      summary: 'Rotate a biometric device API key (also reactivates the device)',
      request: {
        params: z.object({ id: z.string().regex(/^[0-9a-fA-F]{24}$/) }),
      },
      responses: { 200: { description: 'New API key returned once' }, 403: {}, 404: {} },
    },
    async (c) => {
      try {
        const org = await resolveTrustedOrganization(c);
        if (!org.ok) return c.json({ error: org.error }, org.status);
        const id = c.req.param('id');
        const existing = await prisma.biometricDevice.findFirst({
          where: { id, organizationId: org.organizationId, deletedAt: null },
        });
        if (!existing) return c.json({ error: 'Device not found' }, 404);

        const apiKey = DEVICE_KEY_PREFIX + randomBytes(24).toString('hex');
        const salt = randomBytes(16).toString('hex');
        const device = await prisma.biometricDevice.update({
          where: { id },
          data: {
            apiKeySalt: salt,
            apiKeyHash: hashDeviceKey(apiKey, salt),
            isActive: true,
          },
        });
        return c.json({ device: publicDevice(device), api_key: apiKey }, 200);
      } catch (error) {
        return c.json({ error: error.message || 'Internal server error' }, 500);
      }
    },
  );

  openapi(
    {
      method: 'post',
      path: '/attendance/biometric/devices/{id}/revoke',
      tags: ['Attendance'],
      summary: 'Revoke a biometric device (its key stops working immediately)',
      request: {
        params: z.object({ id: z.string().regex(/^[0-9a-fA-F]{24}$/) }),
      },
      responses: { 200: { description: 'Device revoked' }, 403: {}, 404: {} },
    },
    async (c) => {
      try {
        const org = await resolveTrustedOrganization(c);
        if (!org.ok) return c.json({ error: org.error }, org.status);
        const id = c.req.param('id');
        const existing = await prisma.biometricDevice.findFirst({
          where: { id, organizationId: org.organizationId, deletedAt: null },
        });
        if (!existing) return c.json({ error: 'Device not found' }, 404);
        const device = await prisma.biometricDevice.update({
          where: { id },
          data: { isActive: false },
        });
        return c.json({ device: publicDevice(device) }, 200);
      } catch (error) {
        return c.json({ error: error.message || 'Internal server error' }, 500);
      }
    },
  );

  // ------------------ Create Attendance ------------------
  openapi(
    {
      method: 'post',
      path: '/attendance',
      tags: ['Attendance'],
      summary: 'Create manual attendance entry',
      request: {
        body: {
          content: {
            'application/json': {
              schema: createAttendanceSchema,
            },
          },
        },
      },
      responses: {
        201: {
          description: 'Attendance created',
          content: {
            'application/json': {
              schema: attendanceObjectSchema,
            },
          },
        },
        400: { description: 'Validation error' },
        403: { description: 'Target employee not in the trusted organization' },
        409: { description: 'Attendance already exists for this date' },
      },
    },
    async (c) => {
      try {
        const body = createAttendanceSchema.parse(await c.req.json());

        // Phase 4A′.1 — manual creation is an organization-admin workflow
        // (server.js already classifies POST /attendance as authAdmin; that
        // check rejects employee tokens with 403 'Invalid token scope').
        // Re-assert the principal here so a future auth-wiring change can
        // never expose an unscoped write.
        if (!c.get('adminId')) {
          return c.json(
            {
              error:
                'Forbidden: manual attendance creation requires an organization administrator',
            },
            403,
          );
        }

        // The body's organization_id participates in trusted-context
        // VERIFICATION: it is fed into the same context channel the Phase 3D
        // resolver reads, so resolveTrustedOrganization applies its usual
        // rules — every well-formed context value (body, headers, query) must
        // be one of the admin's own memberships or the request is rejected
        // 403 BEFORE any query/mutation. The body value is a verified hint,
        // never client-authoritative.
        c.set('organizationId', body.organization_id);

        // Target employee must exist inside the trusted organization
        // (same Phase 4A′ helper used by list/recompute). A forged employee
        // id pointing at another organization's employee is rejected 403.
        const identity = await resolveAttendanceIdentity(c, body.employee_id);
        if (!identity.ok) {
          return c.json({ error: identity.error }, identity.status);
        }

        // Trusted, membership-verified values overwrite anything the client
        // sent — the downstream write can only ever see the org proven above.
        body.organization_id = identity.organizationId;
        body.employee_id = identity.employeeId;

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.CreateAttendance(body, (err, res) => {
            if (err) return reject(err);
            resolve(res);
          });
        });

        return c.json(resp, 201);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json(
            {
              error: 'Validation failed',
              details: error.errors.map((e) => ({
                field: e.path.join('.'),
                message: e.message,
              })),
            },
            400,
          );
        }

        if (error.code === grpc.status.ALREADY_EXISTS) {
          return c.json(
            { error: error.message || 'Attendance already exists for this date' },
            409,
          );
        }

        // Phase 4A′.1: downstream organization/employee mismatch refusal
        // (defense-in-depth in the attendance service) surfaces as 403, never
        // as an opaque 500.
        if (error.code === grpc.status.PERMISSION_DENIED) {
          return c.json(
            { error: error.message || 'Forbidden' },
            403,
          );
        }

        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  // ------------------ Recompute ------------------
  openapi(
    {
      method: 'post',
      path: '/attendance/recompute',
      tags: ['Attendance'],
      summary: 'Recompute attendance for a given date',
      request: {
        body: {
          content: {
            'application/json': {
              schema: recomputeSchema,
            },
          },
        },
      },
      responses: {
        200: {
          description: 'Attendance recomputed',
          content: {
            'application/json': {
              schema: attendanceObjectSchema,
            },
          },
        },
        404: { description: 'No attendance for given date' },
      },
    },
    async (c) => {
      try {
        const body = recomputeSchema.parse(await c.req.json());

        // Phase 4A′: employee tokens may only recompute their own attendance;
        // admin tokens are scoped to a target employee inside the trusted org.
        const identity = await resolveAttendanceIdentity(c, body.employee_id);
        if (!identity.ok) {
          return c.json({ error: identity.error }, identity.status);
        }
        body.employee_id = identity.employeeId;

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.RecomputeAttendance(body, (err, res) => {
            if (err) return reject(err);
            resolve(res);
          });
        });

        return c.json(resp, 200);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json(
            {
              error: 'Validation failed',
              details: error.errors.map((e) => ({
                field: e.path.join('.'),
                message: e.message,
              })),
            },
            400,
          );
        }

        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  // ------------------ List Attendance ------------------
  openapi(
    {
      method: 'get',
      path: '/attendance',
      tags: ['Attendance'],
      summary: 'List attendance for an employee in a month',
      request: {
        query: listAttendanceQuerySchema,
      },
      responses: {
        200: {
          description: 'List of attendance records',
          content: {
            'application/json': {
              schema: z.object({
                attendance: z.array(attendanceObjectSchema),
              }),
            },
          },
        },
      },
    },
    async (c) => {
      try {
        const query = c.req.valid('query');

        // Phase 4A′: employee tokens are locked to their own records (the
        // employee_id query param can never expand scope); admin tokens are
        // scoped to a target employee inside the trusted organization.
        const identity = await resolveAttendanceIdentity(c, query.employee_id);
        if (!identity.ok) {
          return c.json({ error: identity.error }, identity.status);
        }

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.ListAttendance(
            {
              employee_id: identity.employeeId,
              month: query.month,
            },
            (err, res) => {
              if (err) return reject(err);
              resolve(res);
            },
          );
        });

        return c.json(resp, 200);
      } catch (error) {
        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  /* ============================================================
   Organization Attendance Report
  ============================================================ */

  openapi(
    {
      method: 'get',
      path: '/attendance/report',
      tags: ['Attendance'],
      summary: 'Initiate attendance report generation (async)',
      request: {
        query: orgAttendanceReportQuerySchema,
      },
      responses: {
        200: {
          description: 'Report job started',
          content: {
            'application/json': {
              schema: z.object({
                report_id: z.string(),
                status: z.string(),
                success: z.boolean(),
                message: z.string(),
              }),
            },
          },
        },
        400: { description: 'Validation failed' },
      },
    },
    async (c) => {
      try {
        const query = c.req.valid('query');

        const payload = {
          organization_id: query.organization_id,
          department_id: query.department_id || "",
          designation_id: query.designation_id || "",
          employee_id: query.employee_id || "",
          start_date: query.start_date || "",
          end_date: query.end_date || "",
        };

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.AttendanceReport(payload, (err, res) => {
            if (err) return reject(err);
            resolve(res);
          });
        });

        return c.json(resp, 200);

      } catch (error) {
        console.error('[attendance-report route]', error);
        return c.json(
          { error: error.message || 'Internal server error' },
          500
        );
      }
    }
  );

  const getReportResultSchema = z.object({
    report_id: z.string().min(24).max(24),
  });

  openapi(
    {
      method: 'get',
      path: '/attendance/report/result',
      tags: ['Attendance'],
      summary: 'Fetch the processed attendance report (after async generation)',
      request: {
        query: getReportResultSchema,
      },
      responses: {
        200: {
          description: 'Report result fetched',
          content: {
            'application/json': {
              schema: z.object({
                report: z.object({
                  id: z.string(),
                  organization_id: z.string(),
                  department_id: z.string(),
                  designation_id: z.string(),
                  employee_id: z.string(),

                  status: z.string(),

                  start_date: z.string(),
                  end_date: z.string(),

                  initiated_at: z.string(),
                  started_at: z.string(),
                  completed_at: z.string(),
                  failed_at: z.string(),

                  failing_reason: z.string(),
                }),
                success: z.boolean(),
                message: z.string(),
              }),
            },
          },
        },
      },
    },
    async (c) => {
      try {
        const query = c.req.valid('query');

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.GetAttendanceReportResult(
            { report_id: query.report_id },
            (err, res) => {
              if (err) return reject(err);
              resolve(res);
            }
          );
        });

        return c.json({
          ...resp,
          report: {
            ...resp.report,
            data: JSON.parse(resp.report.responseData).sort((a, b) => new Date(b.date) - new Date(a.date)),
          }
        }, 200);

      } catch (error) {
        console.error('[attendance-report-result route]', error);
        return c.json(
          { error: error.message || 'Internal server error' },
          500
        );
      }
    }
  );
  const listReportsSchema = z.object({
    organization_id: z.string().min(24).max(24),
    page: z.string().optional(),
    limit: z.string().optional(),
  });

  openapi(
    {
      method: 'get',
      path: '/attendance/report/list',
      tags: ['Attendance'],
      summary: 'List all attendance report requests with pagination',
      request: {
        query: listReportsSchema,
      },
      responses: {
        200: {
          description: 'Paginated list of reports',
          content: {
            'application/json': {
              schema: z.object({
                reports: z.array(
                  z.object({
                    id: z.string(),
                    organization_id: z.string(),
                    department_id: z.string(),
                    designation_id: z.string(),
                    employee_id: z.string(),

                    status: z.string(),

                    start_date: z.string(),
                    end_date: z.string(),

                    initiated_at: z.string(),
                    started_at: z.string(),
                    completed_at: z.string(),
                    failed_at: z.string(),

                    failing_reason: z.string(),
                  })
                ),
                page: z.number(),
                limit: z.number(),
                total: z.number(),
                success: z.boolean(),
              }),
            },
          },
        },
      },
    },
    async (c) => {
      try {
        const query = c.req.valid('query');

        const payload = {
          organization_id: query.organization_id,
          page: Number(query.page) || 1,
          limit: Number(query.limit) || 10,
        };

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.ListAttendanceReports(payload, (err, res) => {
            if (err) return reject(err);
            resolve(res);
          });
        });

        return c.json(resp, 200);

      } catch (error) {
        console.error('[attendance-report-list route]', error);
        return c.json(
          { error: error.message || 'Internal server error' },
          500
        );
      }
    }
  );


  /* ============================================================
     Attendance Policy Routes
  ============================================================ */

  // Create
  openapi(
    {
      method: 'post',
      path: '/attendance-policies',
      tags: ['Attendance Policies'],
      summary: 'Create attendance policy',
      request: {
        body: {
          content: {
            'application/json': {
              schema: attendancePolicyCreateSchema,
            },
          },
        },
      },
      responses: {
        201: {
          description: 'Created',
          content: {
            'application/json': {
              schema: attendancePolicyResponseSchema,
            },
          },
        },
      },
    },
    async (c) => {
      try {
        const body = attendancePolicyCreateSchema.parse(await c.req.json());

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.CreateAttendancePolicy(body, (err, res) => {
            if (err) return reject(err);
            resolve(res);
          });
        });

        return c.json(resp, 201);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json(
            {
              error: 'Validation failed',
              details: error.errors.map((e) => ({
                field: e.path.join('.'),
                message: e.message,
              })),
            },
            400,
          );
        }
        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  // Update
  openapi(
    {
      method: 'put',
      path: '/attendance-policies/{id}',
      tags: ['Attendance Policies'],
      summary: 'Update attendance policy',
      request: {
        params: z.object({
          id: z.string(),
        }),
        body: {
          content: {
            'application/json': {
              schema: attendancePolicyCreateSchema.partial(),
            },
          },
        },
      },
      responses: {
        200: {
          description: 'Updated',
          content: {
            'application/json': {
              schema: attendancePolicyResponseSchema,
            },
          },
        },
        404: { description: 'Not found' },
      },
    },
    async (c) => {
      try {
        const id = c.req.param('id');
        const body = attendancePolicyCreateSchema
          .partial()
          .parse(await c.req.json());

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.UpdateAttendancePolicy(
            { policy_id: id, data: body },
            (err, res) => {
              if (err) return reject(err);
              resolve(res);
            },
          );
        });

        return c.json(resp, 200);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json(
            {
              error: 'Validation failed',
              details: error.errors.map((e) => ({
                field: e.path.join('.'),
                message: e.message,
              })),
            },
            400,
          );
        }
        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  // List
  openapi(
    {
      method: 'get',
      path: '/attendance-policies',
      tags: ['Attendance Policies'],
      summary: 'List attendance policies for org',
      request: {
        query: z.object({
          organization_id: z.string(),
        }),
      },
      responses: {
        200: {
          description: 'List',
          content: {
            'application/json': {
              schema: z.object({
                policies: z.array(attendancePolicyResponseSchema),
              }),
            },
          },
        },
      },
    },
    async (c) => {
      try {
        const query = c.req.valid('query');

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.ListAttendancePolicy(
            { organization_id: query.organization_id },
            (err, res) => {
              if (err) return reject(err);
              resolve(res);
            },
          );
        });

        return c.json(resp, 200);
      } catch (error) {
        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  /* ============================================================
     Network Policy Routes
  ============================================================ */

  // Create
  openapi(
    {
      method: 'post',
      path: '/network-policies',
      tags: ['Network Policies'],
      summary: 'Create network policy (IP restriction)',
      request: {
        body: {
          content: {
            'application/json': {
              schema: networkPolicyCreateSchema,
            },
          },
        },
      },
      responses: {
        201: {
          description: 'Created',
          content: {
            'application/json': {
              schema: networkPolicyResponseSchema,
            },
          },
        },
      },
    },
    async (c) => {
      try {
        const body = networkPolicyCreateSchema.parse(await c.req.json());

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.CreateNetworkPolicy(body, (err, res) => {
            if (err) return reject(err);
            resolve(res);
          });
        });

        return c.json(resp, 201);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json(
            {
              error: 'Validation failed',
              details: error.errors.map((e) => ({
                field: e.path.join('.'),
                message: e.message,
              })),
            },
            400,
          );
        }
        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  // Update
  openapi(
    {
      method: 'put',
      path: '/network-policies/{id}',
      tags: ['Network Policies'],
      summary: 'Update network policy',
      request: {
        params: z.object({
          id: z.string(),
        }),
        body: {
          content: {
            'application/json': {
              schema: networkPolicyCreateSchema.partial(),
            },
          },
        },
      },
      responses: {
        200: {
          description: 'Updated',
          content: {
            'application/json': {
              schema: networkPolicyResponseSchema,
            },
          },
        },
        404: { description: 'Not found' },
      },
    },
    async (c) => {
      try {
        const id = c.req.param('id');
        const body = networkPolicyCreateSchema
          .partial()
          .parse(await c.req.json());

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.UpdateNetworkPolicy(
            { policy_id: id, data: body },
            (err, res) => {
              if (err) return reject(err);
              resolve(res);
            },
          );
        });

        return c.json(resp, 200);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json(
            {
              error: 'Validation failed',
              details: error.errors.map((e) => ({
                field: e.path.join('.'),
                message: e.message,
              })),
            },
            400,
          );
        }
        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  // List
  openapi(
    {
      method: 'get',
      path: '/network-policies',
      tags: ['Network Policies'],
      summary: 'List network policies for org',
      request: {
        query: z.object({
          organization_id: z.string(),
        }),
      },
      responses: {
        200: {
          description: 'List',
          content: {
            'application/json': {
              schema: z.object({
                policies: z.array(networkPolicyResponseSchema),
              }),
            },
          },
        },
      },
    },
    async (c) => {
      try {
        const query = c.req.valid('query');

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.ListNetworkPolicy(
            { organization_id: query.organization_id },
            (err, res) => {
              if (err) return reject(err);
              resolve(res);
            },
          );
        });

        return c.json(resp, 200);
      } catch (error) {
        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  /* ============================================================
     GeoFence Routes
  ============================================================ */

  // Create
  openapi(
    {
      method: 'post',
      path: '/geo-fences',
      tags: ['Geo Fences'],
      summary: 'Create geofence for attendance',
      request: {
        body: {
          content: {
            'application/json': {
              schema: geoFenceCreateSchema,
            },
          },
        },
      },
      responses: {
        201: {
          description: 'Created',
          content: {
            'application/json': {
              schema: geoFenceResponseSchema,
            },
          },
        },
      },
    },
    async (c) => {
      try {
        const body = geoFenceCreateSchema.parse(await c.req.json());

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.CreateGeoFence(body, (err, res) => {
            if (err) return reject(err);
            resolve(res);
          });
        });

        return c.json(resp, 201);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json(
            {
              error: 'Validation failed',
              details: error.errors.map((e) => ({
                field: e.path.join('.'),
                message: e.message,
              })),
            },
            400,
          );
        }
        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  // Update
  openapi(
    {
      method: 'put',
      path: '/geo-fences/{id}',
      tags: ['Geo Fences'],
      summary: 'Update geofence',
      request: {
        params: z.object({
          id: z.string(),
        }),
        body: {
          content: {
            'application/json': {
              schema: geoFenceCreateSchema.partial(),
            },
          },
        },
      },
      responses: {
        200: {
          description: 'Updated',
          content: {
            'application/json': {
              schema: geoFenceResponseSchema,
            },
          },
        },
        404: { description: 'Not found' },
      },
    },
    async (c) => {
      try {
        const id = c.req.param('id');
        const body = geoFenceCreateSchema.partial().parse(await c.req.json());

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.UpdateGeoFence(
            { geofence_id: id, data: body },
            (err, res) => {
              if (err) return reject(err);
              resolve(res);
            },
          );
        });

        return c.json(resp, 200);
      } catch (error) {
        if (error instanceof ZodError) {
          return c.json(
            {
              error: 'Validation failed',
              details: error.errors.map((e) => ({
                field: e.path.join('.'),
                message: e.message,
              })),
            },
            400,
          );
        }
        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );

  // List
  openapi(
    {
      method: 'get',
      path: '/geo-fences',
      tags: ['Geo Fences'],
      summary: 'List geofences for organization',
      request: {
        query: z.object({
          organization_id: z.string(),
        }),
      },
      responses: {
        200: {
          description: 'List',
          content: {
            'application/json': {
              schema: z.object({
                geofences: z.array(geoFenceResponseSchema),
              }),
            },
          },
        },
      },
    },
    async (c) => {
      try {
        const query = c.req.valid('query');

        const resp = await new Promise((resolve, reject) => {
          attendanceClient.ListGeoFence(
            { organization_id: query.organization_id },
            (err, res) => {
              if (err) return reject(err);
              resolve(res);
            },
          );
        });

        return c.json(resp, 200);
      } catch (error) {
        return c.json(
          { error: error.message || 'Internal server error' },
          500,
        );
      }
    },
  );
}
