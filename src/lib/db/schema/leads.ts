import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  date,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

import { idColumn, softDelete, timestamps } from "./_helpers";
import { profiles } from "./auth";
import { centers } from "./org";
import { pipelineStages } from "./reference";

/**
 * The sales object. Identity is the *person*, not the enquiry — many
 * `enquiries` rows can point at one `leads` row. Stops changing after the
 * sales->accounts gate (Phase 4); `students` is the academics object,
 * created at the second gate, and never queries this table.
 */
export const leads = pgTable(
  "leads",
  {
    id: idColumn(),
    /** Human-friendly reference number, distinct from the uuid PK. */
    leadNumber: bigserial("lead_number", { mode: "number" }).notNull(),

    studentName: text("student_name").notNull(),
    fatherName: text("father_name"),
    motherName: text("mother_name"),

    primaryPhone: text("primary_phone").notNull(),
    alternatePhone: text("alternate_phone"),
    parentPhone: text("parent_phone"),
    /**
     * The number this person uses on WhatsApp, when it is not the one
     * they were entered under — a student who fills in a form with their
     * own mobile and does the actual talking on a parent's handset.
     *
     * Null means "the same as `primaryPhone`", which is true of nearly
     * every lead. Readers coalesce; nothing backfills it, because filling
     * it in everywhere would be inventing data to avoid one `??`.
     */
    whatsappPhone: text("whatsapp_phone"),
    /**
     * The id the website gave the enquiry that first brought this person
     * in through a form. Every outcome reported back to the marketing
     * sheet names it (lib/outcomes), which is how a page or source is
     * joined to the admission it produced. Set once, never overwritten:
     * a later form fill by the same person is the same lead, and the
     * first submission is the one that earned it.
     */
    submissionId: text("submission_id"),
    email: text("email"),

    dob: date("dob"),
    gender: text("gender"),

    addressLine: text("address_line"),
    city: text("city"),
    district: text("district"),
    state: text("state"),
    stateOther: text("state_other"),
    pincode: text("pincode"),
    country: text("country").notNull().default("India"),

    educationStatus: text("education_status"),
    schoolCollege: text("school_college"),
    board: text("board"),
    parentsOccupation: text("parents_occupation"),
    previousAttempts: integer("previous_attempts"),

    interestedExams: text("interested_exams").array(),
    examYear: text("exam_year"),
    coursesInterested: text("courses_interested").array(),
    preferredMode: text("preferred_mode"),

    firstTouchSource: text("first_touch_source"),
    firstTouchSubSource: text("first_touch_sub_source"),
    firstTouchCampaign: text("first_touch_campaign"),
    lastTouchSource: text("last_touch_source"),
    lastTouchSubSource: text("last_touch_sub_source"),
    lastTouchCampaign: text("last_touch_campaign"),
    gclid: text("gclid"),
    fbclid: text("fbclid"),
    utm: jsonb("utm").$type<Record<string, unknown>>(),

    centerId: uuid("center_id").references(() => centers.id, { onDelete: "restrict" }),
    assignedTo: uuid("assigned_to").references(() => profiles.id, { onDelete: "set null" }),
    /**
     * @deprecated Retired by migration 0099. Funnel position is no longer a
     * separate dimension: `temperature` is the one status. Kept (frozen at
     * each lead's last stage) so that history is not destroyed in the same
     * migration that stops using it — a later migration drops it once the
     * new model has been seen working. Nothing may read or write it;
     * tests/no-stage.spec.ts fails the build if anything does.
     */
    stageId: uuid("stage_id").references(() => pipelineStages.id, { onDelete: "restrict" }),

    /**
     * THE status. One of the values of the `temperature` dropdown — Not
     * contacted, Contacted, Cold, Warm, Hot, Took admission, Future
     * prospect, Negative, Wrong target, AFD India student, Joined
     * competitor — each with a `kind` that drives behaviour (see
     * lib/leads/temperature-kinds.ts). A `won` kind can only be set by
     * confirming an admission: enforced by the `enforce_lead_status`
     * trigger (migration 0099), not by application code.
     *
     * FK to dropdown_options(category='temperature') by value — no hard
     * FK, see dropdown_options.
     */
    temperature: text("temperature"),
    temperatureOverrideUntil: timestamp("temperature_override_until", { withTimezone: true }),
    /** Literal 'rule', or a profiles.id as text when a human set it. */
    temperatureSetBy: text("temperature_set_by"),

    score: integer("score"),
    isCompetitorStudent: boolean("is_competitor_student").notNull().default(false),
    competitorInstitute: text("competitor_institute"),

    referredByLeadId: uuid("referred_by_lead_id").references((): AnyPgColumn => leads.id, {
      onDelete: "set null",
    }),

    brochureSent: boolean("brochure_sent").notNull().default(false),

    /**
     * When this lead was last handed to whoever owns it now. Maintained by
     * a database trigger (migration 0071), not by the four places that
     * write `assigned_to` — a fifth will be added one day and would not
     * know to set it.
     */
    assignedAt: timestamp("assigned_at", { withTimezone: true }),
    firstResponseAt: timestamp("first_response_at", { withTimezone: true }),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }),
    nextFollowupAt: timestamp("next_followup_at", { withTimezone: true }),

    slaBreached: boolean("sla_breached").notNull().default(false),
    /**
     * The highest escalation rung (`at_hours`) this lead has already been
     * escalated to, so the sweep tells a centre head once rather than
     * every hour until somebody touches the lead. Cleared when the SLA
     * clears, so a lead that goes bad again escalates again from the
     * bottom of the ladder.
     */
    slaEscalatedAtHours: integer("sla_escalated_at_hours"),

    consentStatus: text("consent_status"),
    consentSource: text("consent_source"),
    consentAt: timestamp("consent_at", { withTimezone: true }),

    doNotContact: boolean("do_not_contact").notNull().default(false),
    optedOutChannels: text("opted_out_channels").array(),

    lostReason: text("lost_reason"),
    lostReasonDetail: text("lost_reason_detail"),
    lostAt: timestamp("lost_at", { withTimezone: true }),

    mergedIntoLeadId: uuid("merged_into_lead_id").references((): AnyPgColumn => leads.id, {
      onDelete: "set null",
    }),

    /** Escape hatch for custom fields (field_definitions, is_core = false) — no migration needed. */
    custom: jsonb("custom").$type<Record<string, unknown>>(),

    /**
     * The lead's own student-profile-form link. One per lead, minted on
     * demand by the counsellor, so the form arrives already bound to the
     * person it is about — no identity matching, no chance of a submission
     * landing on the wrong record.
     *
     * Nullable because most leads never reach this stage: the form goes
     * out only once sales have confirmed the student is joining.
     */
    profileFormToken: text("profile_form_token").unique(),
    profileFormSentAt: timestamp("profile_form_sent_at", { withTimezone: true }),
    profileFormSubmittedAt: timestamp("profile_form_submitted_at", { withTimezone: true }),
    /** The student's own answers, keyed by student field_definitions.key. */
    /** When the student's profile form was applied to this lead (name and blank details). Once only. */
    profileFormAppliedAt: timestamp("profile_form_applied_at", { withTimezone: true }),
    /** When the contacts on this lead's profile form were last put on the right databases. */
    profileContactsSyncedAt: timestamp("profile_contacts_synced_at", { withTimezone: true }),
    profileFormData: jsonb("profile_form_data").$type<Record<string, unknown>>(),
    /**
     * When somebody read the submitted form. Null on a submitted form means
     * it is still new, which is what the red count on Student Profile Forms
     * counts — see migration 0076.
     *
     * The step exists so the badge can mean something. Without it the only
     * honest counts were "every form ever", which never reaches zero, and
     * "the last few days", which empties itself whether or not anybody
     * looked.
     */
    profileFormReviewedAt: timestamp("profile_form_reviewed_at", { withTimezone: true }),
    profileFormReviewedBy: uuid("profile_form_reviewed_by").references((): AnyPgColumn => profiles.id, {
      onDelete: "set null",
    }),
    ...timestamps(),
    /**
     * Who deleted this lead, and the reason they gave.
     *
     * The audit log has both, but a reason you have to look up somewhere
     * else is a reason nobody reads — and the person deciding whether to
     * restore a lead is standing in the deleted list, not in the audit
     * screen. Null for a lead soft-deleted by the merge path, which has its
     * own explanation in `merged_into_lead_id`.
     */
    deletedBy: uuid("deleted_by").references((): AnyPgColumn => profiles.id, {
      onDelete: "set null",
    }),
    deletedReason: text("deleted_reason"),
    ...softDelete(),
  },
  (t) => [uniqueIndex("leads_lead_number_uq").on(t.leadNumber)],
);

export const identifierKindEnum = pgEnum("identifier_kind", ["phone", "email"]);

export const leadIdentifiers = pgTable(
  "lead_identifiers",
  {
    id: idColumn(),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    kind: identifierKindEnum("kind").notNull(),
    /** Phones: E.164 via normalizePhone(). Emails: lowercased/trimmed. */
    valueNormalised: text("value_normalised").notNull(),
    isPrimary: boolean("is_primary").notNull().default(false),
    ...timestamps(),
    ...softDelete(),
  },
  (t) => [
    uniqueIndex("lead_identifiers_kind_value_uq")
      .on(t.kind, t.valueNormalised)
      .where(sql`deleted_at is null`),
  ],
);

/**
 * One row per inbound event — a form fill, an ad lead, a walk-in. Many
 * enquiries per lead is what makes source attribution honest: lead volume
 * by source is a count of enquiries, unique-people volume is a count of
 * leads. Never updated after insert; the record of what actually happened.
 */
export const enquiries = pgTable("enquiries", {
  id: idColumn(),
  leadId: uuid("lead_id")
    .notNull()
    .references(() => leads.id, { onDelete: "cascade" }),
  source: text("source").notNull(),
  subSource: text("sub_source"),
  campaignId: text("campaign_id"),
  adsetId: text("adset_id"),
  adId: text("ad_id"),
  /**
   * Which paid platform's spend this enquiry belongs to, when it is paid
   * at all. Null for everything that is not advertising, and null for
   * the built-in Meta and Google webhooks, whose `source` already says
   * which platform they are. Set from `custom_webhooks.ad_platform` so a
   * Google Ads feed wired up as a custom endpoint is attributed without
   * the report having to guess from a display name.
   */
  adPlatform: text("ad_platform"),
  utm: jsonb("utm").$type<Record<string, unknown>>(),
  gclid: text("gclid"),
  fbclid: text("fbclid"),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  raw: jsonb("raw").$type<Record<string, unknown>>(),
  dedupeKey: text("dedupe_key"),
  wasDuplicate: boolean("was_duplicate").notNull().default(false),
  ingestBatchId: uuid("ingest_batch_id"),
  ...timestamps(),
});

export const leadMerges = pgTable("lead_merges", {
  id: idColumn(),
  survivorLeadId: uuid("survivor_lead_id")
    .notNull()
    .references(() => leads.id, { onDelete: "restrict" }),
  mergedLeadId: uuid("merged_lead_id")
    .notNull()
    .references(() => leads.id, { onDelete: "restrict" }),
  mergedBy: uuid("merged_by").references(() => profiles.id, { onDelete: "set null" }),
  reason: text("reason"),
  snapshot: jsonb("snapshot").$type<Record<string, unknown>>(),
  ...timestamps(),
});

export const mergeReviewStatusEnum = pgEnum("merge_review_status", [
  "pending",
  "confirmed",
  "rejected",
]);

/**
 * Where resolveOrCreateLead() parks a match it isn't confident enough to
 * make automatically (e.g. same name + district, different phone) —
 * never guessed, never dropped.
 */
export const mergeReviewQueue = pgTable("merge_review_queue", {
  id: idColumn(),
  leadId: uuid("lead_id")
    .notNull()
    .references(() => leads.id, { onDelete: "cascade" }),
  candidateLeadId: uuid("candidate_lead_id")
    .notNull()
    .references(() => leads.id, { onDelete: "cascade" }),
  score: numeric("score", { precision: 5, scale: 2 }),
  status: mergeReviewStatusEnum("status").notNull().default("pending"),
  reviewedBy: uuid("reviewed_by").references(() => profiles.id, { onDelete: "set null" }),
  ...timestamps(),
});

/**
 * @deprecated Retired by migration 0099 — superseded by `temperatureHistory`.
 * Kept because it is the only record of where each lead used to be.
 *
 * Written ONLY by a database trigger on leads.stage_id (docs/03-V1-AUDIT.md
 * D6) — v1 wrote this from one endpoint and missed every other path, so its
 * time-in-stage data was silently incomplete. Application code never
 * inserts here directly; there is no INSERT policy granting it.
 */
export const stageHistory = pgTable("stage_history", {
  id: idColumn(),
  leadId: uuid("lead_id")
    .notNull()
    .references(() => leads.id, { onDelete: "cascade" }),
  fromStage: uuid("from_stage").references(() => pipelineStages.id, { onDelete: "set null" }),
  toStage: uuid("to_stage")
    .notNull()
    .references(() => pipelineStages.id, { onDelete: "restrict" }),
  changedBy: uuid("changed_by").references(() => profiles.id, { onDelete: "set null" }),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  durationInPreviousSeconds: integer("duration_in_previous_seconds"),
});

/**
 * Every change of a lead's status, written ONLY by the
 * `write_temperature_history` trigger (migration 0099) — the same rule
 * that governed `stage_history` for the same reason (docs/03-V1-AUDIT.md
 * D6): a history written by application code is a history that every write
 * path has to remember to write. There is no INSERT policy; the trigger is
 * security definer.
 *
 * Feeds time-in-status (the SLA sweep's `in_status` measure) and the
 * funnel reports.
 */
export const temperatureHistory = pgTable("temperature_history", {
  id: idColumn(),
  leadId: uuid("lead_id")
    .notNull()
    .references(() => leads.id, { onDelete: "cascade" }),
  fromTemperature: text("from_temperature"),
  toTemperature: text("to_temperature"),
  changedBy: uuid("changed_by").references(() => profiles.id, { onDelete: "set null" }),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  durationInPreviousSeconds: integer("duration_in_previous_seconds"),
});
