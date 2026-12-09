// ============================================================================
// Biometric punch support for the attendance module.
//
// Mirrors the fail-closed design of webPunchPolicy.js but intentionally has
// NO IP / geo gate: a punch coming from a registered biometric device is
// authorized by (a) the device API key verified at the gateway and (b) the
// Time Tracking Policy's explicit BIO_METRIC source, resolved for the employee
// and the punch's own business date. The TTP remains the single source of
// truth for which capture channels are enabled — sources live only in the
// policy's `sources` column, never in a config section.
//
// Every denial throws { code: PERMISSION_DENIED, message } so the gateway maps
// it to HTTP 403, exactly like the WEB punch gate.
// ============================================================================

import { grpc } from "@jury-hrms/proto";
import { resolveTimeTrackingPolicy } from "./policyResolution.js";

/** Canonical source token stored on attendance logs for device punches. */
export const BIOMETRIC_SOURCE = "BIO_METRIC";

const FUTURE_SKEW_MS = 5 * 60 * 1000;
const MAX_PAST_MS =
  Math.max(1, Number(process.env.BIOMETRIC_PUNCH_MAX_AGE_HOURS) || 24) * 3600e3;

// ISO date-time with optional seconds/fraction and OPTIONAL timezone. A
// timestamp without an offset is interpreted in the server's local timezone,
// which is the same convention Attendance.date uses for its calendar key.
const ISO_WITH_TIME =
  /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/;
const EPOCH = /^\d{10,13}$/;

function deny(message) {
  throw { code: grpc.status.PERMISSION_DENIED, message };
}

/** True when a punch request declares the biometric capture channel. */
export function isBiometricSource(source) {
  return (
    typeof source === "string" && source.trim().toUpperCase() === BIOMETRIC_SOURCE
  );
}

/**
 * Validates an optional device-recorded punch timestamp. Returns null when
 * absent (the server clock is then used), and throws PERMISSION_DENIED for a
 * malformed, stale or future-dated value — a device must never rewrite
 * arbitrary attendance history with an untrusted timestamp.
 */
export function resolveDevicePunchAt(value, now = new Date()) {
  if (value === undefined || value === null || value === "") return now;

  let parsed = null;
  if (typeof value === "number" && Number.isFinite(value)) {
    parsed = new Date(value < 1e11 ? value * 1000 : value);
  } else if (typeof value === "string") {
    const raw = value.trim();
    if (EPOCH.test(raw)) {
      const epoch = Number(raw);
      parsed = new Date(epoch < 1e11 ? epoch * 1000 : epoch);
    } else if (ISO_WITH_TIME.test(raw)) {
      parsed = new Date(raw);
    }
  }

  if (!parsed || Number.isNaN(parsed.getTime())) {
    deny(
      "Invalid device punch_time: expected an ISO-8601 date-time or an epoch timestamp."
    );
  }

  const delta = now.getTime() - parsed.getTime();
  if (delta > MAX_PAST_MS) {
    deny(`Device punch_time is outside the permitted ${MAX_PAST_MS / 3600e3}-hour window.`);
  }
  if (delta < -FUTURE_SKEW_MS) {
    deny("Device punch_time cannot be in the future.");
  }
  return parsed;
}

/**
 * Biometric punch gate. Throws on denial, returns normally when eligible.
 *
 * @param {{ employee: object, businessDate: Date }} params
 *   employee     - trusted employee record loaded by CheckIn/CheckOut.
 *   businessDate - the punch's business-date calendar key (local midnight),
 *                  so a delayed device punch is checked against the policy
 *                  that was effective on the day it actually happened.
 */
export async function enforceBiometricPunchPolicy({ employee, businessDate }) {
  if (!employee?.id || !employee?.organizationId) {
    deny("Employee organization could not be verified for this punch.");
  }

  const { policy } = await resolveTimeTrackingPolicy({
    employeeId: employee.id,
    organizationId: employee.organizationId,
    date: businessDate,
  });

  if (!policy) {
    deny(
      "No active time tracking policy applies to this employee; biometric clock-in/out is not permitted."
    );
  }

  if (!Array.isArray(policy.sources) || !policy.sources.includes(BIOMETRIC_SOURCE)) {
    deny("Biometric time tracking is not enabled by the time tracking policy.");
  }
}
