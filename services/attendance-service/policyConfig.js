// ============================================================================
// Phase 1 — Time Tracking Policy configuration contract.
//
// Source of truth: Admin UI Time Tracking Policy wizard
// (Admin/app/components/attendance/TimeTrackingPolicyWizard.vue -> defaultConfig()
//  + TimeTrackingConfigScreens.vue option sets).
//
// The 85+ wizard keys are stored as FIVE validated JSON sections instead of
// dozens of columns. Every section has a strict schema:
//   - unknown keys are rejected (.strict())  -> no arbitrary structures
//   - every key has a default                -> parse({}) yields a full section
//   - enum fields only accept the exact UI option sets
//
// These schemas are the single source of truth used by the attendance-service
// gRPC handlers before any persistence, and are reusable by later API phases.
// Cross-field rules are limited to conditional requirement checks (enabled
// restriction/requirement must carry configured values — allowed days and
// reason options); deeper business rules belong to the phases that activate
// each section.
// ============================================================================

import { z } from "zod";

/* ---------------------------------------------------------------------------
 * Canonical option sets (mirrors of the UI option arrays)
 *------------------------------------------------------------------------- */

export const ATTENDANCE_SOURCES = ["BIO_METRIC", "WEB", "REMOTE"];

export const POLICY_CREATE_STATUSES = ["DRAFT", "ACTIVE"];
export const POLICY_UPDATE_STATUSES = ["DRAFT", "ACTIVE"]; // ARCHIVED only via archive

const FREQUENCIES = ["Week", "Month", "Quarter", "Half Year", "Year"];
const ADJUSTMENT_MODES = ["add missing logs", "add/edit all logs"];
/** Canonical day values (project convention — same set as the weekly-off
 *  module's DAYS enum; display labels are rendered by the UI, never stored). */
const REMOTE_DAYS = [
  "MONDAY",
  "TUESDAY",
  "WEDNESDAY",
  "THURSDAY",
  "FRIDAY",
  "SATURDAY",
  "SUNDAY",
];
const PRORATE_BASES = ["Joining date", "Probation end date"];
const RESTRICTION_TYPES = [
  "Holidays & Weekly Offs",
  "Holidays Only",
  "Weekly Offs Only",
];
const PARTIAL_LIMIT_MODES = ["Minutes", "Times", "Minutes And Times"];

/** English ordinal generator — identical to the UI's ordinal() helper. */
const ordinal = (n) => {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};
/** 1st .. 31st — the exact past-date cutoff options from the UI. */
export const ORDINAL_DAYS = Array.from({ length: 31 }, (_, i) =>
  ordinal(i + 1)
);

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;

/* ---------------------------------------------------------------------------
 * Field primitives
 *------------------------------------------------------------------------- */

/**
 * Numeric wizard inputs — every numeric field in TimeTrackingConfigScreens.vue
 * is `<input type="number" v-model.number>`, so the runtime value is a NUMBER
 * when set and '' when untouched/empty (Vue's `.number` modifier keeps '' as-is;
 * NaN cases never reach the payload). Canonical payload type: `number | ''`
 * where '' means "not set" (0 is a distinct, valid value).
 *
 * NOTE: this intentionally accepts NO digit-strings — the UI cannot produce
 * them, so accepting them would allow two representations in stored JSON.
 */
const intText = (def = "") =>
  z
    .custom(
      (v) =>
        v === "" ||
        (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 9999),
      { message: "must be a non-negative integer (max 9999)" }
    )
    .default(def);

const bool = (def = false) => z.boolean().default(def);

/** Frequency selects — all use the same option set as the UI. */
const frequency = (def = "Week") => z.enum(FREQUENCIES).default(def);

/** Past-date cutoff selects — ordinals 1st..31st. */
const cutoffDay = (def = "10th") => z.enum(ORDINAL_DAYS).default(def);

const objectIdList = () =>
  z
    .array(z.string().regex(OBJECT_ID, "must be a 24-char ObjectId"))
    .default(() => []);

/**
 * Admin-configured option lists (On-duty reasons, regularisation reasons).
 * Values are trimmed strings — blanks are rejected (min(1) runs after trim),
 * duplicates are rejected, order is preserved by the array itself, and a
 * reasonable per-reason length cap mirrors the approval-assignee limit.
 */
const reasonList = () =>
  z
    .array(
      z
        .string()
        .trim()
        .min(1, "must not be blank")
        .max(200, "must be at most 200 characters")
    )
    .refine((a) => new Set(a).size === a.length, "must not contain duplicates")
    .default(() => []);

/* ---------------------------------------------------------------------------
 * capture — reserved for capture-related business configuration.
 *
 * Source SELECTION is canonical in the policy's explicit `sources` column
 * (BIO_METRIC / WEB / REMOTE). The wizard's step-1 answers (bio-metric
 * Yes/No, capture method) are frontend state that maps 1:1 onto sources[]
 * and are intentionally NOT stored here — no field in this section may
 * independently re-encode which attendance sources are enabled (that would
 * allow contradictory configuration, e.g. sources=["WEB"] while a local
 * flag claims biometric is on). Unknown keys are rejected by .strict().
 *------------------------------------------------------------------------- */
export const captureSectionSchema = z.object({}).strict();

/* ---------------------------------------------------------------------------
 * web — Web Clock-in card (clock-in toggle, IP restriction, first comment).
 *------------------------------------------------------------------------- */
export const webSectionSchema = z
  .object({
    webClockIn: bool(true),
    firstClockInCommentRequired: bool(false),
    ipRestrictionEnabled: bool(false),
    selectedIpNetworkIds: objectIdList(),
  })
  .strict();

/* ---------------------------------------------------------------------------
 * remote — Remote Work card (WFH body + On-duty body + Additional settings).
 *------------------------------------------------------------------------- */
export const remoteSectionSchema = z
  .object({
    // Remote Work toggles
    workFromHome: bool(false),
    onDuty: bool(false),

    // Work From Home body
    workFromHomeMaxDaysEnabled: bool(false),
    workFromHomeMaxDays: intText(""),
    workFromHomeFrequency: frequency("Week"),
    workFromHomeProrateEnabled: bool(false),
    workFromHomeProrateBasis: z.enum(PRORATE_BASES).default("Joining date"),
    workFromHomeHalfDay: bool(false),
    workFromHomeHourly: bool(false),
    workFromHomePriorNoticeEnabled: bool(false),
    workFromHomePriorNoticeDays: intText(""),
    workFromHomeApprovalEnabled: bool(false),
    workFromHomeApprovalThreshold: intText(""),
    workFromHomeApprovalFrequency: frequency("Week"),
    workFromHomeLimitEnabled: bool(false),
    workFromHomeApplicationWindowEnabled: bool(false),
    workFromHomeApplicationWindowDays: intText(""),
    workFromHomePastDateEnabled: bool(false),
    workFromHomePastDateCutoff: cutoffDay("10th"),
    workFromHomeDaysEnabled: bool(false),
    workFromHomeAllowedDays: z
      .array(z.enum(REMOTE_DAYS))
      .refine((a) => new Set(a).size === a.length, "must not contain duplicate days")
      .default(() => []),

    // On-duty body
    onDutyMaxDaysEnabled: bool(false),
    onDutyMaxDays: intText(""),
    onDutyFrequency: frequency("Week"),
    onDutyHalfDay: bool(false),
    onDutyHourly: bool(false),
    onDutyPriorNoticeEnabled: bool(false),
    onDutyPriorNoticeDays: intText(""),
    onDutyApprovalEnabled: bool(false),
    onDutyApprovalThreshold: intText(""),
    onDutyApprovalFrequency: frequency("Week"),
    onDutyLimitEnabled: bool(false),
    onDutyApplicationWindowEnabled: bool(false),
    onDutyApplicationWindowDays: intText(""),
    onDutyPastDateEnabled: bool(false),
    onDutyPastDateCutoff: cutoffDay("10th"),
    onDutyReasonRequired: bool(false),
    // Admin-configured reason OPTIONS the employee picks from when submitting
    // a future On-Duty request (employee request flow itself is a later phase).
    onDutyReasons: reasonList(),

    // Additional Settings (business rules — apply when WFH OR On-duty is on;
    // NOTE: `remoteAdditionalSettingsExpanded` is UI accordion state and is
    // deliberately NOT part of this schema — .strict() rejects it.)
    remoteAdditionalRestrictionEnabled: bool(false),
    remoteAdditionalRestrictionType: z
      .enum(RESTRICTION_TYPES)
      .default("Holidays & Weekly Offs"),
    remoteAdditionalAttachmentRequired: bool(false),
    remoteAdditionalAdvanceLimitEnabled: bool(false),
    remoteAdditionalAdvanceLimitDays: intText(""),
    remoteAdditionalClockInOutEnabled: bool(false),
  })
  .strict()
  // Conditional requirement checks (API clients are validated too, not just
  // the UI): enabled restriction/requirement must come with configured values.
  .superRefine((val, ctx) => {
    if (val.workFromHomeDaysEnabled && val.workFromHomeAllowedDays.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["workFromHomeAllowedDays"],
        message:
          "select at least one allowed day when the WFH day restriction is enabled",
      });
    }
    if (val.onDutyReasonRequired && val.onDutyReasons.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["onDutyReasons"],
        message:
          "at least one on-duty reason is required when reason selection is required",
      });
    }
  });

/* ---------------------------------------------------------------------------
 * regularisation — Attendance Adjustment + Attendance Regularisation +
 * Partial Day cards.
 *------------------------------------------------------------------------- */
export const regularisationSectionSchema = z
  .object({
    // Attendance Adjustment
    attendanceAdjustmentEnabled: bool(false),
    attendanceAdjustmentMode: z.enum(ADJUSTMENT_MODES).default("add/edit all logs"),
    attendanceAdjustmentFrequencyEnabled: bool(false),
    attendanceAdjustmentTimes: intText(""),
    attendanceAdjustmentFrequency: frequency("Week"),
    adjustmentDaysAfterIncidentEnabled: bool(false),
    adjustmentDaysAfterIncident: intText(""),
    pastDateCutoffEnabled: bool(false),
    pastDateCutoffDay: cutoffDay("10th"),

    // Attendance Regularisation
    attendanceRegularisationEnabled: bool(false),
    attendanceRegularisationMode: z.enum(ADJUSTMENT_MODES).default("add/edit all logs"),
    attendanceRegularisationFrequencyEnabled: bool(false),
    attendanceRegularisationTimes: intText(""),
    attendanceRegularisationFrequency: frequency("Week"),
    attendanceRegularisationDaysAfterIncidentEnabled: bool(false),
    attendanceRegularisationDaysAfterIncident: intText(""),
    attendanceRegularisationPastDateCutoffEnabled: bool(false),
    attendanceRegularisationPastDateCutoff: cutoffDay("10th"),
    attendanceRegularisationReasonRequired: bool(false),
    // Admin-configured reason OPTIONS the employee picks from when submitting
    // a future regularisation request (employee request flow is a later phase).
    attendanceRegularisationReasons: reasonList(),

    // Partial Day
    partialDayEnabled: bool(false),
    partialDayLimitMode: z.enum(PARTIAL_LIMIT_MODES).default("Minutes"),
    partialDayDuration: intText(""),
    partialDayTimes: intText(""),
    partialDayPeriod: z.enum([...FREQUENCIES, ""]).default(""),
    partialDayLateEnabled: bool(false),
    partialDayLateValue: intText(""),
    partialDayEarlyEnabled: bool(false),
    partialDayEarlyValue: intText(""),
    partialDayAbsenceEnabled: bool(false),
    partialDayAbsenceValue: intText(""),
    partialDayCommentRequired: bool(false),
    partialDayAdvanceEnabled: bool(false),
    partialDayAdvanceDays: intText(""),
    partialDayPastDatedAllowed: bool(false),
  })
  .strict()
  // Conditional requirement check (validated for API clients too).
  .superRefine((val, ctx) => {
    if (
      val.attendanceRegularisationReasonRequired &&
      val.attendanceRegularisationReasons.length === 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["attendanceRegularisationReasons"],
        message:
          "at least one regularisation reason is required when reason selection is required",
      });
    }
  });

/* ---------------------------------------------------------------------------
 * approval — Mandatory Approval card.
 * (Level enforcement maps onto the approval engine in Phase 8; the level
 * structure is persisted from day one so the contract is stable.)
 *------------------------------------------------------------------------- */
export const approvalSectionSchema = z
  .object({
    mandatoryApprovalEnabled: bool(false),
    mandatoryApprovalThreshold: z.number().int().min(0).max(9999).default(0),
    mandatoryApprovalFrequency: frequency("Week"),
    mandatoryApprovalLevels: z
      .array(
        z
          .object({
            id: z.number().int().positive(),
            assignees: z
              .array(z.string().min(1).max(200))
              .default(() => []),
          })
          .strict()
      )
      .default(() => [{ id: 1, assignees: [] }]),
    mandatoryApprovalAutoApproveMissing: bool(false),
    mandatoryApprovalDailyDigest: bool(false),
  })
  .strict();

/* ---------------------------------------------------------------------------
 * Section registry + parsing helpers
 *------------------------------------------------------------------------- */

export const POLICY_SECTION_NAMES = [
  "capture",
  "regularisation",
  "remote",
  "web",
  "approval",
];

const SECTION_SCHEMAS = {
  capture: captureSectionSchema,
  regularisation: regularisationSectionSchema,
  remote: remoteSectionSchema,
  web: webSectionSchema,
  approval: approvalSectionSchema,
};

export class PolicyConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "PolicyConfigError";
    this.code = "INVALID_ARGUMENT";
  }
}

function formatIssues(section, issues) {
  return issues
    .map((i) => {
      const path = i.path && i.path.length ? i.path.join(".") : "<root>";
      return `${section}.${path}: ${i.message}`;
    })
    .join("; ");
}

/**
 * Parse one section (missing/undefined -> full defaults).
 * Throws PolicyConfigError with field-level detail on invalid values.
 */
export function parseSection(sectionName, raw) {
  const schema = SECTION_SCHEMAS[sectionName];
  if (!schema) throw new PolicyConfigError(`Unknown policy section: ${sectionName}`);
  const result = schema.safeParse(raw ?? {});
  if (!result.success) {
    throw new PolicyConfigError(
      `Invalid ${sectionName} section: ${formatIssues(sectionName, result.error.issues)}`
    );
  }
  return result.data;
}

/**
 * Parse all five sections from an object of raw section values.
 * Any missing section gets its schema defaults.
 */
export function parsePolicySections(raw = {}) {
  const out = {};
  for (const name of POLICY_SECTION_NAMES) {
    out[name] = parseSection(name, raw[name]);
  }
  return out;
}

/**
 * Parse a proto JSON-string section field:
 *   '' / null / undefined -> defaults (create) or caller-handled (update)
 *   otherwise strict JSON object parse + section validation.
 */
export function parseSectionJson(sectionName, jsonString) {
  if (jsonString === "" || jsonString === null || jsonString === undefined) {
    return parseSection(sectionName, undefined);
  }
  let raw;
  try {
    raw = JSON.parse(jsonString);
  } catch {
    throw new PolicyConfigError(
      `Invalid ${sectionName} section: must be valid JSON`
    );
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PolicyConfigError(
      `Invalid ${sectionName} section: must be a JSON object`
    );
  }
  return parseSection(sectionName, raw);
}

/**
 * Validate the explicit `sources` list (never inferred from config).
 * Returns a de-duplicated array; throws PolicyConfigError when invalid.
 */
export function validateSources(sources) {
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new PolicyConfigError(
      `sources: at least one of ${ATTENDANCE_SOURCES.join(", ")} is required`
    );
  }
  const unique = [...new Set(sources)];
  for (const s of unique) {
    if (!ATTENDANCE_SOURCES.includes(s)) {
      throw new PolicyConfigError(
        `sources: unknown value "${s}" (allowed: ${ATTENDANCE_SOURCES.join(", ")})`
      );
    }
  }
  return unique;
}
