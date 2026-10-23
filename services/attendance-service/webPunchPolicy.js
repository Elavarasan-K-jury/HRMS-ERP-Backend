// ============================================================================
// Phase 1 — TTP is the SINGLE source of truth for WEB punch eligibility.
//
// enforceWebPunchPolicy({ employee, ipAddress }) runs before any attendance
// row or log write in CheckIn and CheckOut and enforces, in order:
//   1. resolveTimeTrackingPolicy(employee, org, punch work date) — the SAME
//      resolver the TTP module uses (employee assignment with effective-date
//      coverage -> organization ACTIVE default -> NONE). No policy ID from
//      any request body is ever consulted; the organization always comes
//      from the trusted employee record (Phase 4A'/4A'.1).
//   2. No resolved policy (NONE / employee not found) -> DENY. There is no
//      silent fallback to legacy attendance/network policies and no silent
//      "no policy = unrestricted".
//   3. policy.sources must include 'WEB'.
//   4. web_config.webClockIn must be true (strict Zod parse of the stored
//      section; a corrupt section fails closed).
//   5. web_config.ipRestrictionEnabled == false -> no TTP IP allowlist.
//      When enabled, the client IP must match at least one SELECTED
//      OrganizationIpNetwork row that is owned by the trusted organization,
//      isEnabled and not soft-deleted. Every failure mode fails CLOSED:
//        - missing / malformed client IP            -> deny
//        - empty selectedIpNetworkIds               -> deny (configuration)
//        - selection with no valid enabled networks -> deny (foreign /
//                                                      disabled / deleted)
//        - no network match                         -> deny
//
// Trust boundary: `ipAddress` is the SERVER-CONTROLLED value the API gateway
// stamps into the internal gRPC request (apps/api-gateway/routes/
// attendance.routes.js overwrites any client-supplied ip_address with
// resolveClientIp(c) — socket peer, forwarded headers only behind an
// explicitly configured TRUSTED_PROXY_HOPS). Direct gRPC callers are
// internal-only by deployment; the service still fails closed on empty or
// malformed values.
//
// This module NEVER reads AttendancePolicies, NetworkPolicies or GeoFences.
// Phase 2.1: the legacy AttendancePolicies thresholds are ALSO removed from
// STATUS CALCULATION (computeAttendanceStatus in server.js) — attendance
// classification now derives from Shift Master required hours only.
//
// IP matching notes: the OrganizationIpNetwork contract (ip_network.routes.js
// save-time Zod) stores IPv4 only (fromIp/toIp strict IPv4, RANGE inclusive
// fromIp <= toIp). Consequently a native IPv6 client IP cannot match any
// network and fails closed; IPv4-mapped IPv6 (::ffff:a.b.c.d) is normalized
// to IPv4 first, mirroring the gateway Phase 3A resolver.
// ============================================================================

import { grpc } from "@jury-hrms/proto";
import { prisma } from "@jury-hrms/db/client.js";
import { parseSection } from "./policyConfig.js";
import {
  resolveTimeTrackingPolicy,
  todayDateOnly,
  RESOLVE_REASON,
} from "./policyResolution.js";

/** Strict dotted-quad IPv4 (same numeric convention as the gateway's
 *  ip_whitelist_resolver.ipv4ToInt — numeric, never lexical). */
const IPV4_REGEX =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** Uniform denial: PERMISSION_DENIED maps to HTTP 403 at the gateway. */
function deny(message) {
  throw { code: grpc.status.PERMISSION_DENIED, message };
}

/**
 * Normalizes a trusted client IP to a comparable IPv4 string, or null when
 * the value cannot be used for allowlist matching (fail closed):
 *  - trims whitespace and strips IPv6 zone ids (fe80::1%eth0)
 *  - IPv4-mapped IPv6 (::ffff:1.2.3.4) -> IPv4
 *  - valid IPv4 kept verbatim; anything else (empty, garbage, native IPv6,
 *    since the network schema stores IPv4 only) -> null
 */
export function normalizeGateIp(raw) {
  if (typeof raw !== "string") return null;
  let address = raw.trim();
  const zoneIndex = address.indexOf("%");
  if (zoneIndex !== -1) address = address.slice(0, zoneIndex).trim();
  if (address === "") return null;

  if (address.toLowerCase().startsWith("::ffff:")) {
    const rest = address.slice(7);
    return IPV4_REGEX.test(rest) ? rest : null;
  }
  return IPV4_REGEX.test(address) ? address : null;
}

/** IPv4 dotted-quad -> unsigned 32-bit number; null when invalid. */
export function ipv4ToInt(ip) {
  if (typeof ip !== "string" || !IPV4_REGEX.test(ip.trim())) return null;
  const parts = ip.trim().split(".");
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

/**
 * Inclusive matching of a normalized client IP against one network row.
 * SINGLE: exact match on fromIp. RANGE: fromIp <= ip <= toIp (numeric).
 * Malformed rows (unknown ipType, invalid/inverted bounds) never match —
 * a broken row can only deny, never allow.
 */
export function networkAllows(network, ipInt) {
  if (!network || ipInt === null) return false;
  const lo = ipv4ToInt(network.fromIp);
  if (lo === null) return false;
  if (network.ipType === "SINGLE") return ipInt === lo;
  if (network.ipType === "RANGE") {
    const hi = ipv4ToInt(network.toIp);
    if (hi === null || hi < lo) return false;
    return ipInt >= lo && ipInt <= hi;
  }
  return false;
}

/**
 * Phase 1 WEB punch gate. Throws { code, message } (gRPC semantics) on any
 * denial; returns normally when the punch is eligible.
 *
 * @param {{ employee: object, ipAddress: string|undefined|null }} params
 *   employee   — trusted employee record already loaded by CheckIn/CheckOut
 *                (its own organizationId is the ONLY organization used).
 *   ipAddress  — server-stamped trusted client IP from the gateway.
 */
export async function enforceWebPunchPolicy({ employee, ipAddress }) {
  if (!employee?.id || !employee?.organizationId) {
    deny("Employee organization could not be verified for this punch.");
  }

  // Applicable attendance work date: server-local today at local midnight —
  // the exact convention Attendance.date uses for punch rows.
  const { policy } = await resolveTimeTrackingPolicy({
    employeeId: employee.id,
    organizationId: employee.organizationId,
    date: todayDateOnly(),
  });

  // No applicable active policy (NONE or employee-not-found): DENY.
  // Never falls back to legacy AttendancePolicies / NetworkPolicies.
  if (!policy) {
    deny(
      "No active time tracking policy applies to this employee; WEB clock-in/out is not permitted."
    );
  }

  // sources gate: only WEB-enabled policies authorize portal punches.
  if (!Array.isArray(policy.sources) || !policy.sources.includes("WEB")) {
    deny("WEB time tracking is not enabled by the time tracking policy.");
  }

  // Strict Zod parse of the stored web section (unknown keys rejected,
  // defaults applied). A corrupt stored section fails CLOSED.
  let web;
  try {
    web = parseSection("web", policy.webConfig);
  } catch {
    deny(
      "Time tracking policy web configuration is invalid; WEB clock-in/out is not permitted."
    );
  }

  if (!web.webClockIn) {
    deny("Web clock-in is disabled by the time tracking policy.");
  }

  // IP restriction disabled in TTP -> no TTP allowlist applies here.
  if (!web.ipRestrictionEnabled) return;

  // --- Fail-closed IP restriction ladder -------------------------------

  const clientIp = normalizeGateIp(ipAddress);
  if (clientIp === null) {
    deny("A valid client IP address is required by the IP-restriction policy.");
  }

  if (web.selectedIpNetworkIds.length === 0) {
    deny(
      "IP restriction is enabled but the time tracking policy selects no IP networks (configuration error)."
    );
  }

  // Org-scoped load: foreign-organization ids can never resolve here.
  // deletedAt is checked in JS (a Mongo `deletedAt: null` filter does not
  // match rows where the field is absent) — same rule as validateIpNetworks.
  const rows = await prisma.organizationIpNetwork.findMany({
    where: {
      id: { in: web.selectedIpNetworkIds },
      organizationId: employee.organizationId,
    },
    select: {
      id: true,
      ipType: true,
      fromIp: true,
      toIp: true,
      isEnabled: true,
      deletedAt: true,
    },
  });
  const live = rows.filter((row) => !row.deletedAt && row.isEnabled);
  if (live.length === 0) {
    deny(
      "IP restriction is enabled but none of the selected IP networks are valid, enabled and in this organization (configuration error)."
    );
  }

  const ipInt = ipv4ToInt(clientIp);
  if (ipInt === null) {
    // Native IPv6 (or otherwise non-IPv4) client: the network schema stores
    // IPv4 only, so no match is possible — fail closed, never guess.
    deny("A valid client IP address is required by the IP-restriction policy.");
  }

  if (!live.some((network) => networkAllows(network, ipInt))) {
    deny("Client IP address is not within any allowed IP network.");
  }
}
