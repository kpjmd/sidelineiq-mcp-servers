import { getDatabase } from "../../shared/database.js";
import { McpToolError } from "../../shared/errors.js";
import { hashPayload } from "../../shared/hash.js";
import { checkTitle, lintDeskPost, type LintFinding } from "./linter.js";
import { assembleDeskHandoff } from "./desk-handoff.js";
import { checkKpjmdLive, type LiveCheckResult } from "./kpjmd-live.js";
import {
  mergeCorrection,
  refusingBlockers,
  sizeCapViolations,
  type CorrectableMeta,
  type CorrectionDiff,
  type MergedCorrection,
} from "./desk-correction.js";
import {
  deskContentHash,
  normalizeMeta,
  normalizeSections,
  serializeSections,
  type DeskMeta,
  type DeskSections,
} from "./desk-sections.js";
import {
  normalizeEntityDates,
  normalizeThreadListItem,
  normalizePostDates,
  addWeeks,
  toIsoDate,
} from "./date-utils.js";
import {
  evaluatePublishGate,
  computeAccuracyRecord,
  pickScoredWindow,
  resolveActualIso,
  assertCanAttest,
  assertMdConfirmations,
  assertNamedPhysician,
  slugify,
  summarizeCtaClicks,
} from "./service.js";
import type { PublishedWindowRow, ScoredWindow } from "./service.js";
import type {
  InjuryPost,
  MdReview,
  MdReviewStatus,
  PostStatus,
  RejectPostInput,
  RejectPostResult,
  SupersedePostsInput,
  SupersedePostsResult,
  Sport,
  ContentType,
} from "../../shared/types.js";

// ── Audit log types ──────────────────────────────────────────────────
export type AuditActor = "system" | "md" | "automation" | "agent";

export interface AuditAppendInput {
  actor: AuditActor;
  actor_id?: string;
  entity_type: string;
  entity_id?: string;
  action: string;
  before?: unknown;
  after?: unknown;
  payload?: Record<string, unknown>;
}

export interface AuditEntry {
  id: string;
  ts: string;
  actor: AuditActor;
  actor_id: string | null;
  entity_type: string;
  entity_id: string | null;
  action: string;
  before_hash: string | null;
  after_hash: string | null;
  payload: Record<string, unknown> | null;
}

// ── Baseline metrics types (024_metrics.sql) ─────────────────────────
// The allowlists mirror the table's CHECK constraints; the zod enums in
// tools.ts are built from these so the three cannot drift.
export const METRIC_NAMES = [
  "x_followers",
  "farcaster_followers",
  "web_monthly_uniques",
  "web_monthly_pageviews",
] as const;
export type MetricName = (typeof METRIC_NAMES)[number];

export const METRIC_SOURCES = ["neynar", "x_api", "manual"] as const;
export type MetricSource = (typeof METRIC_SOURCES)[number];

export const CTA_LINKS = ["cta", "byline"] as const;
export type CtaLink = (typeof CTA_LINKS)[number];

export interface RecordMetricSnapshotInput {
  metric: MetricName;
  value: number;
  source: MetricSource;
  /** 'YYYY-MM-DD'. Omitted → today in UTC, computed by the database. */
  day?: string;
  detail?: Record<string, unknown>;
}

export interface MetricSnapshot {
  metric: MetricName;
  day: string;
  value: number;
  source: MetricSource;
  detail: Record<string, unknown> | null;
  recorded_at: string;
}

export interface CtaClickRow {
  day: string;
  post_slug: string;
  link: CtaLink;
  clicks: number;
}

export interface CtaClickSummary {
  rows: CtaClickRow[];
  total: number;
  by_link: Record<CtaLink, number>;
  by_post: Array<{ post_slug: string; clicks: number }>;
}

// ── Social engagement types ───────────────────────────────────────────
export interface InsertProcessedMentionInput {
  platform: string;
  mention_id: string;
  author_handle: string;
  author_follower_count?: number;
  mention_text: string;
  intent: string;
  intent_confidence?: number;
  action_taken: string;
  reply_content?: string;
  reply_post_id?: string;
  raw_payload?: Record<string, unknown>;
}

export interface InsertPendingCorrectionInput {
  original_post_id?: string;
  mention_id: string;
  platform: string;
  correction_field: string;
  old_value: string;
  new_value: string;
  submitted_by_handle: string;
}

export interface PendingCorrection {
  id: string;
  original_post_id?: string;
  mention_id: string;
  platform: string;
  correction_field: string;
  old_value: string;
  new_value: string;
  submitted_by_handle: string;
  submitted_at: string;
  status: string;
  reviewed_at?: string;
  reviewed_by?: string;
}

export interface CreatePostInput {
  athlete_name: string;
  sport: string;
  team: string;
  injury_type: string;
  injury_severity: string;
  content_type: string;
  headline: string;
  clinical_summary: string;
  return_to_play_min_weeks?: number;
  return_to_play_max_weeks?: number;
  rtp_probability_week_2?: number;
  rtp_probability_week_4?: number;
  rtp_probability_week_8?: number;
  rtp_confidence?: number;
  farcaster_hash?: string;
  twitter_id?: string;
  source_url?: string;
  md_review_required?: boolean;
  md_review_confidence?: number;
  parent_post_id?: string;
  conflict_reason?: string;
  team_timeline_weeks?: number;
  injury_date?: string;
  /** Omitted ⇒ 'PUBLISHED', the 001 DDL default. */
  status?: 'PUBLISHED' | 'PENDING_REVIEW';
  /** With status PENDING_REVIEW, files the md_reviews row in the same statement. */
  md_review_reason?: string;
  /** Migration 023. Omitted ⇒ NULL, which consumers read as not injury-type-led. */
  subject_kind?: 'INJURY_TYPE' | 'ATHLETE';
}

export interface UpdatePostInput {
  athlete_name?: string;
  sport?: string;
  team?: string;
  injury_type?: string;
  injury_severity?: string;
  content_type?: string;
  headline?: string;
  clinical_summary?: string;
  return_to_play_min_weeks?: number;
  return_to_play_max_weeks?: number;
  rtp_probability_week_2?: number;
  rtp_probability_week_4?: number;
  rtp_probability_week_8?: number;
  rtp_confidence?: number;
  farcaster_hash?: string;
  twitter_id?: string;
  source_url?: string;
  md_review_required?: boolean;
  conflict_reason?: string;
  team_timeline_weeks?: number;
}

export interface UpdateMdReviewInput {
  id: string;
  status: "APPROVED" | "REJECTED";
  reviewer_notes?: string;
}

// ── Players & teams ──────────────────────────────────────────────────
export interface UpsertTeamInput {
  sport: string;
  espn_team_id?: string;
  name: string;
  abbreviation?: string;
  location?: string;
  display_name?: string;
  conference?: string;
}

export interface Team {
  id: string;
  sport: string;
  espn_team_id: string | null;
  name: string;
  abbreviation: string | null;
  location: string | null;
  display_name: string | null;
  conference: string | null;
  /** NULL = in editorial coverage. Non-NULL = the club exists but is outside
   *  the leagues we poll, so its players are withheld from resolvePlayer.
   *  Not a tombstone and not a soft delete. See migration 018. */
  left_coverage_at: string | null;
  last_synced_at: string;
  created_at: string;
  updated_at: string;
}

export interface UpsertPlayerInput {
  sport: string;
  espn_athlete_id?: string;
  full_name: string;
  current_team_id?: string;
  position?: string;
  jersey?: string;
  prominence_tier?: number;
  prominence_source?: string;
  // ESPN's reported annual contract salary, whole USD. Omit when ESPN reports
  // no contract — see 019_players_salary.sql for why NULL is not 0.
  salary?: number;
}

export interface Player {
  id: string;
  sport: string;
  espn_athlete_id: string | null;
  full_name: string;
  normalized_name: string;
  current_team_id: string | null;
  position: string | null;
  jersey: string | null;
  prominence_tier: number | null;
  prominence_source: string | null;
  salary: number | null;
  last_synced_at: string;
  retired_at: string | null;
}

export interface ResolvedPlayer {
  player_id: string;
  full_name: string;
  /** ESPN's roster abbreviation ("DE", "WR"). NULL when the roster carries none.
   *  Without it a post-writer has nothing to read and guesses. */
  position: string | null;
  current_team_id: string | null;
  current_team_name: string | null;
  current_team_abbreviation: string | null;
  /** When the team row was last refreshed from ESPN. Lets a consumer weigh how
   *  old the team assignment is instead of treating it as timeless ground
   *  truth. NULL when the player has no team. */
  current_team_synced_at: string | null;
  prominence_tier: number | null;
  confidence: "exact" | "normalized" | "ambiguous" | "miss";
  match_count: number;
}

// ── Injury entities & updates ────────────────────────────────────────
export type Laterality = "LEFT" | "RIGHT" | "BILATERAL" | "UNSPECIFIED";
// VOID (migration 020) is not a lifecycle outcome like the other three — it
// means the thread should never have existed (wrong body part, wrong athlete,
// rejected post). It carries no accuracy_record: scoring a projection that was
// never valid would pollute the platform's accuracy record.
export type EntityStatus = "ACTIVE" | "RESOLVED" | "RETIRED" | "VOID";
export type UpdateKind =
  | "INITIAL"
  | "TRACKING"
  | "CONFLICT"
  | "DEEP_DIVE"
  | "CORRECTION"
  | "RESOLUTION";

export type DateConfidence = "unknown" | "possible" | "probable" | "confirmed";

export interface DateResolutionSource {
  url?: string;
  title?: string;
  stage: "api" | "web_search" | "md_manual";
}

export interface OtmProjection {
  min_weeks: number;
  max_weeks: number;
  probability_week_2?: number;
  probability_week_4?: number;
  probability_week_8?: number;
  projected_return_date?: string | null;
  created_at?: string;
}

/**
 * Provenance of injury_entities.actual_return_date (migration 025).
 * 'detector' — src/monitoring/return-detector.ts in the agents repo.
 * 'md'       — a person, through the dashboard or a hand-run close.
 * 'backfill' — a retrospective script.
 */
export type ReturnSource = "detector" | "md" | "backfill";

export type UnscoreableReason =
  | "no_projection"
  | "no_injury_date"
  | "no_actual_return_date"
  /** Amendment 1, A1.3: first game available, on or after the window floor. */
  | "calendar_censored";

export interface AccuracyRecord {
  projected_return_date: string | null;
  actual_return_date: string | null;
  error_days: number | null;
  within_range: boolean | null;
  otm_min_weeks: number | null;
  otm_max_weeks: number | null;
  /**
   * The PUBLISHED post whose window was scored (Amendment 1, A1.1). null when
   * no published post carried an estimate. ABSENT before 2026-09-16, when the
   * window was read from otm_projection instead.
   */
  scored_post_id?: string | null;
  /**
   * Whether the return was the returning team's first game after injury_date
   * (A1.3). null = the closer could not say. ABSENT before 2026-09-16.
   */
  censored?: boolean | null;
  /**
   * Whether this record can be counted in an accuracy number at all.
   *
   * Every field above is nullable, so a reader could not tell "the projection
   * was wrong" from "we never had the inputs to score it" — and an accuracy
   * page that drops the second kind while counting the first in its
   * denominator reports a different number than the one it names.
   * `scoreable: false` names the missing input instead of going quiet.
   *
   * ABSENT on every row written before 2026-09-15. Readers must treat
   * `scoreable === undefined` as "derive it" — the historical equivalent is
   * `within_range != null` — and never as `false`.
   */
  scoreable?: boolean;
  /** Set only when `scoreable` is false. */
  unscoreable_reason?: UnscoreableReason;
}

export interface InjuryEntity {
  id: string;
  player_id: string;
  body_part: string | null;
  laterality: Laterality;
  injury_type: string | null;
  status: EntityStatus;
  canonical_post_id: string | null;
  first_reported_at: string;
  last_updated_at: string;
  actual_return_date: string | null;
  // Injury-thread date-resolution columns (migration 014). Present after the
  // migration is applied; readers must tolerate absence on older rows.
  injury_date: string | null;
  injury_date_confidence: DateConfidence;
  surgery_date: string | null;
  surgery_confirmed: boolean;
  date_resolution_sources: DateResolutionSource[] | null;
  otm_projection: OtmProjection | null;
  accuracy_record: AccuracyRecord | null;
  returned_at: string | null;
  closed_at: string | null;
  needs_date_review: boolean;
  // Migration 020. Non-null only on status VOID.
  void_reason: string | null;
  // Who set actual_return_date (migration 025). NULL on every row written
  // before it, and on any close that recorded no date. 'md' is the only value
  // that blocks a system write — see closeThread.
  return_source: ReturnSource | null;
}

// A thread row joined with player/team display fields for the MD dashboard list.
/** The return detector's latest hold on a thread. See listThreads. */
export interface ThreadReturnHold {
  action: "return_before_first_report" | "return_before_credible_window";
  candidate_return_date: string | null;
  game_url: string | null;
  first_report_date: string | null;
  earliest_credible_return: string | null;
  injury_date: string | null;
  at: string;
}

export interface ThreadListItem {
  /** Present only when listThreads was called with return_candidates. */
  return_hold?: ThreadReturnHold | null;
  id: string;
  player_id: string;
  athlete_name: string | null;
  sport: string | null;
  team_name: string | null;
  body_part: string | null;
  laterality: Laterality;
  injury_type: string | null;
  status: EntityStatus;
  injury_date: string | null;
  injury_date_confidence: DateConfidence;
  surgery_date: string | null;
  surgery_confirmed: boolean;
  needs_date_review: boolean;
  otm_projection: OtmProjection | null;
  accuracy_record: AccuracyRecord | null;
  // Provenance of the stored dates (migration 014). Legitimately NULL on any
  // thread the resolver has never run on, so a caller distinguishing "never
  // resolved" from "this server predates the column" must test for KEY
  // PRESENCE, not for a non-null value.
  date_resolution_sources: DateResolutionSource[] | null;
  // The post the thread was created from (migration 009). NULL when the entity
  // was minted before any post existed.
  canonical_post_id: string | null;
  actual_return_date: string | null;
  // Provenance of actual_return_date (migration 025). ABSENT on a server that
  // predates it, which is why the return detector treats an undefined here as
  // "unknown", never as "not md".
  return_source: ReturnSource | null;
  returned_at: string | null;
  closed_at: string | null;
  void_reason: string | null;
  // The athlete's ESPN id, off the players join. The detector needs it to build
  // a gamelog URL, and a thread carrying player_id and a name alone gives it no
  // way to reach ESPN — a name lookup would resolve the misspellings the
  // roster is deliberately keyed on.
  espn_athlete_id: string | null;
  /**
   * The window accuracy is scored against (pre-registration Amendment 1): the
   * first PUBLISHED post on the thread that carries an estimate. Not the same
   * as otm_projection, which the latest post of any status wrote. The return
   * detector's too-early bar reads this so that it and the scorer judge one
   * window. null when no published post carries an estimate.
   */
  scored_window: ScoredWindow | null;
  first_reported_at: string;
  last_updated_at: string;
}

export interface InjuryUpdate {
  id: string;
  entity_id: string;
  post_id: string | null;
  update_kind: UpdateKind;
  severity_at_time: string | null;
  team_timeline_weeks: number | null;
  otm_min_weeks: number | null;
  source_url: string | null;
  description: string | null;
  created_at: string;
}

export interface FindMatchingEntityInput {
  player_id: string;
  body_part?: string;
  laterality?: Laterality;
  injury_type?: string;
  recency_days?: number;
}

export interface MatchingEntityResult {
  matched: boolean;
  entity_id: string | null;
  canonical_post_id: string | null;
  body_part: string | null;
  laterality: Laterality | null;
  injury_type: string | null;
  last_update_kind: UpdateKind | null;
  last_severity: string | null;
  last_team_weeks: number | null;
  match_count: number;
}

// ── Desk candidates (Phase 1 promotion path) ─────────────────────────
export type CandidateStatus = "PROPOSED" | "ACCEPTED" | "DISMISSED" | "PROMOTED";
// NEW_POST: candidate proposes a brand-new desk_post (the original Phase 1
// flow). RETURN_WATCH_UPDATE: candidate proposes appending a dated follow-up
// to an already-PUBLISHED desk_post (target_desk_post_id) instead of creating
// a new one — see migration 015.
export type CandidateKind = "NEW_POST" | "RETURN_WATCH_UPDATE";

export interface DeskCandidate {
  id: string;
  entity_id: string;
  source_post_id: string | null;
  promotion_score: number;
  reasons: unknown;
  status: CandidateStatus;
  candidate_kind: CandidateKind;
  target_desk_post_id: string | null;
  proposed_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

export interface ProposeCandidateInput {
  entity_id: string;
  source_post_id?: string;
  promotion_score: number;
  reasons?: unknown;
  // Origin of the proposal: 'system' for auto, MD user id for manual promote.
  proposed_by?: string;
  // Defaults to NEW_POST. RETURN_WATCH_UPDATE requires target_desk_post_id.
  candidate_kind?: CandidateKind;
  target_desk_post_id?: string;
}

// A candidate joined to the display fields the Candidates queue needs so the
// frontend doesn't have to fan out per-row lookups.
export interface CandidateListItem extends DeskCandidate {
  athlete_name: string | null;
  sport: string | null;
  body_part: string | null;
  laterality: Laterality | null;
  injury_type: string | null;
  headline: string | null;
  slug: string | null;
}

// ── Auth / identity (Phase 2 foundation) ─────────────────────────────
// The users table is the authority for role. The desk_publish gate (later
// session) re-derives role from here via getUser; it never trusts a role string
// supplied by the caller. The frontend reaches these only through MCP tools.
export type UserRole = "md" | "editor";

export interface CorrectPublishedPostInput {
  post_id: string;
  expected_version: number;
  corrector_user_id: string;
  correction_note: string;
  headline?: string;
  clinical_summary?: string;
  injury_type?: string;
  injury_date?: string;
  return_to_play_min_weeks?: number;
  return_to_play_max_weeks?: number;
  rtp_probability_week_2?: number;
  rtp_probability_week_4?: number;
  rtp_probability_week_8?: number;
}

export interface CorrectPublishedPostResult {
  post: InjuryPost;
  /** The complete row as it stood before this correction. */
  previous: InjuryPost;
  audit_id: string;
}

export interface User {
  id: string;
  email: string;
  role: UserRole;
  name: string | null;
  created_at: string;
}

export interface UpsertUserInput {
  email: string;
  role: UserRole;
  name?: string;
}

export interface CreateVerificationTokenInput {
  identifier: string;
  token: string;
  expires: string; // ISO 8601
}

export interface VerificationToken {
  identifier: string;
  token: string;
  expires: string;
}

// ── Desk posts (Phase 2C — Tier 2 authored artifact + publish gate) ───
// A desk_post is a physician-attributed Injury Desk breakdown. It moves
// DRAFT → READY (attested) → PUBLISHED, gated server-side by desk_publish:
// DB-derived role must be 'md', the latest attestation's content_hash must
// equal the post's CURRENT hash, and the linter must return zero blockers.
export type DeskPostStatus = "DRAFT" | "READY" | "PUBLISHED" | "RETRACTED";

export interface DeskPost {
  id: string;
  candidate_id: string | null;
  entity_id: string;
  slug: string;
  title: string;
  // Derived from `sections` (see serializeSections). Kept as a column because the
  // linter's prose rules, the audit before/after diff, and desk_post_versions all
  // operate on a single body string.
  markdown_body: string;
  // The seven kpjmd sections. NULL on rows predating migration 016 — such a post
  // lints with a blocker and cannot publish until it is re-sectioned.
  sections: DeskSections | null;
  // kpjmd's optional fields. Covered by content_hash, so editing them after
  // attestation invalidates the publish gate.
  meta: DeskMeta | null;
  draft_json: unknown;
  status: DeskPostStatus;
  version: number;
  author_id: string | null;
  reviewed_by: string | null;
  attestation_id: string | null;
  content_hash: string;
  source_attribution: unknown;
  disclaimer_present: boolean;
  created_at: string;
  updated_at: string;
  // Published on SidelineIQ, set by the desk_publish gate.
  published_at: string | null;
  // Live on kpjmd.com — a SECOND, downstream surface. Only ever set after a
  // server-side fetch of the live URL confirms a 200 AND a matching
  // x-sideline-content-hash meta tag. Never set from a client checkbox.
  kpjmd_published_at: string | null;
  kpjmd_url: string | null;
  kpjmd_content_hash: string | null;
}

export interface DeskAttestation {
  id: string;
  desk_post_id: string;
  reviewer_user_id: string;
  reviewed_source_reports: boolean;
  edited_for_accuracy: boolean;
  framing_confirmed: boolean;
  content_hash: string;
  timestamp: string;
  ip: string | null;
}

// markdown_body is NOT an input on either of these — it is derived from
// sections so the stored body can never disagree with the sections the MD
// actually authored (and attested to).
export interface CreateDraftInput {
  candidate_id: string;
  author_id: string;
  title: string;
  sections: DeskSections;
  meta?: DeskMeta;
  draft_json?: unknown;
  source_attribution?: unknown;
  disclaimer_present?: boolean;
}

export interface UpdateDraftInput {
  desk_post_id: string;
  edited_by: string;
  // Partial: the editor autosaves one section at a time, so an absent key
  // leaves the stored section untouched rather than blanking it.
  sections?: Partial<DeskSections>;
  meta?: DeskMeta;
  title?: string;
  draft_json?: unknown;
  source_attribution?: unknown;
  disclaimer_present?: boolean;
  edit_diff?: unknown;
}

export interface AttestInput {
  desk_post_id: string;
  reviewer_user_id: string;
  reviewed_source_reports: boolean;
  edited_for_accuracy: boolean;
  framing_confirmed: boolean;
  ip?: string;
}

export interface CorrectTitleInput {
  desk_post_id: string;
  reviewer_user_id: string;
  title: string;
  reason: string;
  reviewed_source_reports: boolean;
  edited_for_accuracy: boolean;
  framing_confirmed: boolean;
  ip?: string;
}

export interface CorrectTitleResult {
  post: DeskPost;
  changed: boolean;
  previous_title: string;
  previous_content_hash: string;
  // null on a no-op: nothing changed, so nothing was attested.
  attestation: DeskAttestation | null;
}

export interface CorrectContentInput {
  desk_post_id: string;
  reviewer_user_id: string;
  sections?: Partial<DeskSections>;
  meta?: CorrectableMeta;
  reason: string;
  reviewed_source_reports: boolean;
  edited_for_accuracy: boolean;
  framing_confirmed: boolean;
  ip?: string;
}

export interface CorrectContentResult {
  post: DeskPost;
  changed: boolean;
  diff: CorrectionDiff;
  previous_content_hash: string;
  // null on a no-op: nothing changed, so nothing was attested.
  attestation: DeskAttestation | null;
}

// The structured outcome of the publish gate. A blocked publish is a SUCCESSFUL
// tool call with published:false — the frontend renders `reasons` and maps it to
// HTTP 422. Only true faults (post missing / wrong status) throw McpToolError.
export interface PublishGate {
  role_ok: boolean;
  hash_match: boolean;
  blockers: LintFinding[];
  passed: boolean;
  reasons: string[];
}

export interface PublishResult {
  published: boolean;
  gate: PublishGate;
  post: DeskPost | null;
}

// Like PublishResult, a failed live check is a SUCCESSFUL call with ok:false —
// "not live yet" is a normal state the editor renders, not an error.
export interface KpjmdLiveResult {
  check: LiveCheckResult;
  post: DeskPost;
}

// A desk_post joined to display fields the Injury Desk list view needs.
export interface DeskPostListItem extends DeskPost {
  athlete_name: string | null;
  sport: string | null;
  body_part: string | null;
  laterality: Laterality | null;
  injury_type: string | null;
}

export interface DeskPostDetail {
  post: DeskPost;
  attestations: DeskAttestation[];
}

// ── Desk post updates (Return Watch — migration 015) ─────────────────
// A dated follow-up appended to an already-PUBLISHED desk_post — the
// updates[] array of the kpjmd handoff (desk-handoff.ts). Only PUBLISHED
// posts accept appends (see appendDeskPostUpdate).
export interface DeskPostUpdate {
  id: string;
  desk_post_id: string;
  headline: string;
  markdown_body: string;
  occurred_at: string;
  author_id: string | null;
  content_hash: string;
  created_at: string;
}

export interface AppendUpdateInput {
  desk_post_id: string;
  author_id: string;
  headline: string;
  markdown_body: string;
  occurred_at: string;
  // When set, and the caller has an OPEN RETURN_WATCH_UPDATE candidate
  // targeting this post, that candidate is flipped to PROMOTED atomically
  // with the append — mirrors createDraft's candidate-status-flip so a
  // Return Watch candidate never lingers ACCEPTED-forever after its update
  // has actually been authored.
  candidate_id?: string;
}

// Lowercase, strip diacritics, remove common suffixes, collapse punctuation.
// Shared between upsert (write) and resolve (read) so both sides agree.
export function normalizePlayerName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[''`]/g, "")
    .replace(/[^a-z0-9\s.-]/g, " ")
    .replace(/\b(jr|sr|ii|iii|iv)\.?\b/g, "")
    .replace(/[.-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface ListPostsFilters {
  sport?: Sport;
  athlete_name?: string;
  content_type?: ContentType;
  status?: PostStatus;
}

export class WebDatabaseClient {
  private get sql() {
    return getDatabase();
  }

  // ── Slug helpers ────────────────────────────────────────────────────
  private generateBaseSlug(athleteName: string, injuryType: string, date: Date): string {
    const dateStr = date.toISOString().split("T")[0];
    return slugify(`${athleteName}-${injuryType}-${dateStr}`);
  }

  // Shared uniqueness loop: append -2..-99, falling back to a timestamp suffix.
  // Table-specific existence is supplied as a probe so both callers keep tagged
  // template literals (table names cannot be parameterized).
  private async resolveUniqueSlugWith(
    baseSlug: string,
    exists: (slug: string) => Promise<boolean>,
  ): Promise<string> {
    if (!(await exists(baseSlug))) return baseSlug;
    for (let i = 2; i <= 99; i++) {
      const candidate = `${baseSlug}-${i}`;
      if (!(await exists(candidate))) return candidate;
    }
    return `${baseSlug}-${Date.now()}`;
  }

  private resolveUniqueSlug(baseSlug: string): Promise<string> {
    return this.resolveUniqueSlugWith(
      baseSlug,
      async (slug) => (await this.sql`SELECT id FROM injury_posts WHERE slug = ${slug}`).length > 0,
    );
  }

  // Display fields for the kpjmd handoff (desk-handoff.ts) — desk_posts only
  // carries entity_id, so the athlete's name/sport are one join away via
  // injury_entities → players, mirroring listDeskPosts'/listCandidates' joins.
  private async getAthleteDisplayForEntity(entityId: string): Promise<{
    athlete_name: string | null;
    sport: string | null;
    injury_type: string | null;
  }> {
    const rows = await this.sql`
      SELECT p.full_name AS athlete_name, p.sport AS sport, e.injury_type AS injury_type
      FROM injury_entities e
      LEFT JOIN players p ON p.id = e.player_id
      WHERE e.id = ${entityId}
    `;
    const row = rows[0] as
      | { athlete_name: string | null; sport: string | null; injury_type: string | null }
      | undefined;
    return row ?? { athlete_name: null, sport: null, injury_type: null };
  }

  // Recompute and persist draft_json (the kpjmd handoff snapshot) for a desk
  // post from its current row + updates[]. Called at publish, on every subsequent
  // append, and at retract, so the column never drifts stale (hybrid
  // snapshot/refresh model — see desk-handoff.ts).
  private async refreshDraftJson(post: DeskPost): Promise<void> {
    const [{ athlete_name, sport, injury_type }, updates] = await Promise.all([
      this.getAthleteDisplayForEntity(post.entity_id),
      this.listDeskPostUpdates(post.id),
    ]);
    const handoff = assembleDeskHandoff(post, athlete_name, sport, updates, injury_type);
    await this.sql`
      UPDATE desk_posts SET draft_json = ${JSON.stringify(handoff)} WHERE id = ${post.id}
    `;
  }

  // ── Posts ────────────────────────────────────────────────────────────
  /**
   * Insert a post — and, when it is born PENDING_REVIEW with a reason, its
   * md_reviews row — in ONE statement.
   *
   * `status` used to be undeclared, so every row landed at the DDL default
   * PUBLISHED and the agent flipped it with a SECOND call (flagForMdReview,
   * itself an UPDATE then an INSERT). If that call failed, a post routed to
   * physician review sat PUBLISHED: on the homepage, and in ApprovalSync's
   * hashless-PUBLISHED sweep, which re-casts exactly that to Farcaster and X.
   *
   * A data-modifying CTE is atomic without a transaction API: both inserts
   * commit or neither does, and the md_reviews FK is checked at end of
   * statement, after `p` has inserted the parent. `md_review_filed` tells the
   * caller whether the review row was written, so it knows whether the
   * separate flag call is still needed. A PENDING_REVIEW create WITHOUT a
   * reason is deliberately allowed — it is what an agent that predates this
   * change sends, and it still lands non-public; that agent's flag call then
   * files the row.
   */
  async createPost(data: CreatePostInput): Promise<InjuryPost & { md_review_filed: boolean }> {
    const slug = await this.resolveUniqueSlug(
      this.generateBaseSlug(data.athlete_name, data.injury_type, new Date()),
    );

    const rows = await this.sql`
      WITH p AS (
        INSERT INTO injury_posts (
          athlete_name, sport, team, injury_type, injury_severity,
          content_type, headline, clinical_summary,
          return_to_play_min_weeks, return_to_play_max_weeks,
          rtp_probability_week_2, rtp_probability_week_4, rtp_probability_week_8,
          rtp_confidence, farcaster_hash, twitter_id, source_url, md_review_required,
          md_review_confidence, parent_post_id, slug, conflict_reason, team_timeline_weeks,
          injury_date, status, md_review_reason, subject_kind
        ) VALUES (
          ${data.athlete_name}, ${data.sport}, ${data.team},
          ${data.injury_type}, ${data.injury_severity},
          ${data.content_type}, ${data.headline}, ${data.clinical_summary},
          ${data.return_to_play_min_weeks ?? null}, ${data.return_to_play_max_weeks ?? null},
          ${data.rtp_probability_week_2 ?? null}, ${data.rtp_probability_week_4 ?? null},
          ${data.rtp_probability_week_8 ?? null}, ${data.rtp_confidence ?? null},
          ${data.farcaster_hash ?? null}, ${data.twitter_id ?? null},
          ${data.source_url ?? null}, ${data.md_review_required ?? false},
          ${data.md_review_confidence ?? null},
          ${data.parent_post_id ?? null}, ${slug},
          ${data.conflict_reason ?? null}, ${data.team_timeline_weeks ?? null},
          ${data.injury_date ?? null}, ${data.status ?? 'PUBLISHED'},
          ${data.md_review_reason ?? null}, ${data.subject_kind ?? null}
        )
        RETURNING *
      ),
      r AS (
        INSERT INTO md_reviews (post_id, reason, status)
        SELECT id, md_review_reason, 'PENDING' FROM p
        WHERE p.status = 'PENDING_REVIEW' AND p.md_review_reason IS NOT NULL
        RETURNING id
      )
      SELECT p.*, EXISTS (SELECT 1 FROM r) AS md_review_filed FROM p
    `;
    const row = rows[0] as InjuryPost & { md_review_filed: boolean };
    return { ...normalizePostDates(row), md_review_filed: row.md_review_filed === true };
  }

  async updatePost(
    id: string,
    updates: UpdatePostInput,
    updateReason: string,
  ): Promise<InjuryPost> {
    const setClauses: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    const fields: Array<[string, unknown]> = Object.entries(updates).filter(
      ([, v]) => v !== undefined,
    );

    if (fields.length === 0) {
      throw new McpToolError(
        "No fields to update",
        "Provide at least one field to update in the updates object.",
      );
    }

    for (const [key, value] of fields) {
      setClauses.push(`${key} = $${paramIndex}`);
      values.push(value);
      paramIndex++;
    }

    setClauses.push(`version = version + 1`);
    setClauses.push(`updated_at = NOW()`);

    const query = `
      UPDATE injury_posts
      SET ${setClauses.join(", ")}
      WHERE id = $${paramIndex}
      RETURNING *
    `;
    values.push(id);

    const rows = await this.sql(query, values);

    if (rows.length === 0) {
      throw new McpToolError(
        `Post ${id} not found`,
        "Verify the post_id is correct. Use web_list_posts to find valid post IDs.",
      );
    }

    return normalizePostDates(rows[0] as InjuryPost);
  }

  async countTrackingChildren(parentId: string): Promise<number> {
    const rows = await this.sql`
      SELECT COUNT(*)::int AS count
      FROM injury_posts
      WHERE parent_post_id = ${parentId}
    `;
    return (rows[0] as { count: number }).count;
  }

  async deletePost(id: string): Promise<{ deleted: true; post_id: string }> {
    const rows = await this.sql`
      DELETE FROM injury_posts
      WHERE id = ${id}
      RETURNING id
    `;

    if (rows.length === 0) {
      throw new McpToolError(
        `Post ${id} not found`,
        "Verify the post_id is correct. Use web_list_posts to find valid post IDs.",
      );
    }

    return { deleted: true, post_id: id };
  }

  async approveInjuryPost(id: string): Promise<InjuryPost> {
    const rows = await this.sql`
      UPDATE injury_posts
      SET status = 'PUBLISHED', updated_at = NOW()
      WHERE id = ${id} AND status = 'PENDING_REVIEW'
      RETURNING *
    `;

    if (rows.length === 0) {
      throw new McpToolError(
        "Post not found or not in PENDING_REVIEW status",
        "Verify the post_id is correct and that the post is currently PENDING_REVIEW. Use web_list_md_reviews to find posts awaiting approval.",
      );
    }

    const post = normalizePostDates(rows[0] as InjuryPost);

    // Keep the md_reviews audit row in sync so the admin dashboard's
    // PENDING queue reflects the approval.
    await this.sql`
      UPDATE md_reviews
      SET status = 'APPROVED', reviewed_at = NOW()
      WHERE post_id = ${id} AND status = 'PENDING'
    `;

    return post;
  }

  /**
   * Reject a post: keep the row, mark it REJECTED, close its review.
   *
   * Replaces the hard DELETE the MD's Reject button used to perform. See
   * migration 021 for why. Three things happen and the ORDER matters:
   *
   * 1. The post flips PENDING_REVIEW → REJECTED. Guarded on the source status,
   *    so an already-PUBLISHED post — flagForMdReview(preserve_status) can
   *    attach a PENDING review to live content — is left completely alone and
   *    comes back as post_updated:false rather than throwing. That guard is
   *    what preserves the invariant every reader leans on: a REJECTED row never
   *    published, so it never carries a farcaster_hash or twitter_id.
   * 2. The review row is closed. Post first, review second: if step 2 fails the
   *    item is already unapprovable and still visible in the queue, and
   *    re-clicking Reject is idempotent. The reverse order would leave an
   *    approvable post with a closed review — invisible and still live.
   * 3. The two FKs that ON DELETE SET NULL used to null are nulled by hand.
   *    This is the part that is easy to miss and expensive to get wrong: leave
   *    injury_entities.canonical_post_id pointing at a rejected post and
   *    updateThreadDates can never re-anchor the thread (it backfills only when
   *    NULL); leave injury_updates.post_id and shouldVoidThreadOnReject reads a
   *    previously-rejected post as "other coverage exists" and stops voiding —
   *    the Greenard failure mode migration 020 closed. Doing it here makes the
   *    whole entity/void subsystem see byte-identical inputs to before.
   *
   * The caller must therefore still void the thread BEFORE calling this: after
   * the nulling there is no way to find the entity from the post id.
   */
  async rejectPost(input: RejectPostInput): Promise<RejectPostResult> {
    if ((input.post_id ? 1 : 0) + (input.review_id ? 1 : 0) !== 1) {
      throw new McpToolError(
        "Pass exactly one of post_id or review_id",
        "Use post_id from the Reject button, or review_id from the MD review form.",
      );
    }

    let postId = input.post_id ?? null;
    let reviewId = input.review_id ?? null;

    if (reviewId) {
      const found = await this.sql`
        SELECT post_id FROM md_reviews WHERE id = ${reviewId}
      `;
      if (found.length === 0) {
        throw new McpToolError(
          `MD review ${reviewId} not found`,
          "Verify the review id. Use web_list_md_reviews to find valid review IDs.",
        );
      }
      postId = (found[0] as { post_id: string }).post_id;
    }

    const existing = await this.sql`
      SELECT id, status FROM injury_posts WHERE id = ${postId}
    `;
    if (existing.length === 0) {
      throw new McpToolError(
        `Post ${postId} not found`,
        "Verify the post_id is correct. Use web_list_posts to find valid post IDs.",
      );
    }
    const before = existing[0] as { id: string; status: PostStatus };

    const updated = await this.sql`
      UPDATE injury_posts
      SET status = 'REJECTED',
          retired_at = NOW(),
          retirement_reason = ${input.reason ?? null},
          updated_at = NOW()
      WHERE id = ${postId} AND status = 'PENDING_REVIEW'
      RETURNING id, status
    `;
    const postUpdated = updated.length > 0;

    const reviewRows = await this.sql`
      UPDATE md_reviews
      SET status = 'REJECTED',
          reviewer_notes = COALESCE(${input.reason ?? null}, reviewer_notes),
          reviewed_at = NOW()
      WHERE post_id = ${postId} AND status = 'PENDING'
      RETURNING id
    `;
    if (!reviewId && reviewRows.length > 0) {
      reviewId = (reviewRows[0] as { id: string }).id;
    }

    // Only when the post actually became REJECTED. An untouched PUBLISHED post
    // must keep its entity links — nothing about it was retracted.
    let canonical = 0;
    let updates = 0;
    if (postUpdated) {
      const c = await this.sql`
        UPDATE injury_entities SET canonical_post_id = NULL
        WHERE canonical_post_id = ${postId}
        RETURNING id
      `;
      const u = await this.sql`
        UPDATE injury_updates SET post_id = NULL
        WHERE post_id = ${postId}
        RETURNING id
      `;
      canonical = c.length;
      updates = u.length;
    }

    await this.auditAppend({
      // Same rule as closeThread / reopenThread: only the literal "system" is a
      // machine. This used to hardcode "md", so an ops retirement had no way to
      // be recorded as anything but a physician's decision.
      actor: input.rejected_by === "system" ? "system" : "md",
      actor_id: input.rejected_by,
      entity_type: "injury_post",
      entity_id: postId!,
      action: "reject_post",
      payload: {
        reason: input.reason ?? null,
        post_updated: postUpdated,
        previous_status: before.status,
        entity_links_cleared: { canonical, updates },
      },
    });

    return {
      post_id: postId!,
      review_id: reviewId,
      post_updated: postUpdated,
      post_status: postUpdated ? "REJECTED" : before.status,
      review_status: reviewRows.length > 0 || reviewId ? "REJECTED" : null,
      entity_links_cleared: { canonical, updates },
    };
  }

  /**
   * Retire pending review items that a later post has already published for.
   *
   * The `AND status = 'PENDING_REVIEW'` guard is the structural fail-safe, not
   * a convenience: the agent decides equivalence (content_type, thread,
   * disclosed weeks, severity — see findSupersededPending) and a bug there must
   * never be able to retire something an audience has seen. Anything not
   * pending comes back in `skipped` with the status that blocked it.
   *
   * Unlike a rejection this re-POINTS canonical_post_id rather than nulling it:
   * the superseding post is on the same thread by construction, so it is the
   * correct new anchor. injury_updates.post_id is still nulled — that update
   * row records a report that happened, and the post carrying it is gone.
   */
  async supersedePosts(input: SupersedePostsInput): Promise<SupersedePostsResult> {
    if (input.post_ids.length === 0) return { superseded: [], skipped: [] };

    const rows = await this.sql`
      UPDATE injury_posts
      SET status = 'SUPERSEDED',
          superseded_by = ${input.superseded_by},
          retired_at = NOW(),
          retirement_reason = ${input.reason},
          updated_at = NOW()
      WHERE id = ANY(${input.post_ids}) AND status = 'PENDING_REVIEW'
      RETURNING id
    `;
    const superseded = (rows as Array<{ id: string }>).map((r) => r.id);

    const blocked = await this.sql`
      SELECT id, status FROM injury_posts
      WHERE id = ANY(${input.post_ids}) AND status <> 'SUPERSEDED'
    `;
    const skipped = (blocked as Array<{ id: string; status: PostStatus }>).map((r) => ({
      post_id: r.id,
      status: r.status,
    }));

    if (superseded.length > 0) {
      await this.sql`
        UPDATE md_reviews
        SET status = 'SUPERSEDED', reviewed_at = NOW()
        WHERE post_id = ANY(${superseded}) AND status = 'PENDING'
      `;
      await this.sql`
        UPDATE injury_entities SET canonical_post_id = ${input.superseded_by}
        WHERE canonical_post_id = ANY(${superseded})
      `;
      await this.sql`
        UPDATE injury_updates SET post_id = NULL
        WHERE post_id = ANY(${superseded})
      `;
      for (const id of superseded) {
        await this.auditAppend({
          actor: "system",
          entity_type: "injury_post",
          entity_id: id,
          action: "supersede_post",
          payload: { superseded_by: input.superseded_by, reason: input.reason },
        });
      }
    }

    return { superseded, skipped };
  }

  async getPost(id: string): Promise<InjuryPost | null> {
    const rows = await this.sql`
      SELECT * FROM injury_posts WHERE id = ${id}
    `;
    return rows[0] ? normalizePostDates(rows[0] as InjuryPost) : null;
  }

  async getPostBySlug(slug: string): Promise<InjuryPost | null> {
    const rows = await this.sql`
      SELECT * FROM injury_posts WHERE slug = ${slug}
    `;
    return rows[0] ? normalizePostDates(rows[0] as InjuryPost) : null;
  }

  async getPostBySocialId(platform: 'twitter' | 'farcaster', socialId: string): Promise<InjuryPost | null> {
    const rows = platform === 'twitter'
      ? await this.sql`SELECT * FROM injury_posts WHERE twitter_id = ${socialId} LIMIT 1`
      : await this.sql`SELECT * FROM injury_posts WHERE farcaster_hash = ${socialId} LIMIT 1`;
    return rows[0] ? normalizePostDates(rows[0] as InjuryPost) : null;
  }

  async flagForMdReview(
    id: string,
    reason: string,
    confidenceScore: number | undefined,
    flaggedBy: string,
    preserveStatus = false,
  ): Promise<InjuryPost> {
    // preserveStatus=true is for retrospective flags on already-PUBLISHED posts
    // (legacy fact sweep, post-hoc audits). The default behavior — flipping to
    // PENDING_REVIEW — is correct for new agent-generated content that hasn't
    // published yet, but applying it to live posts pulls them out of any
    // "PUBLISHED only" filter and creates confusing review-queue states.
    //
    // COALESCE: a caller with no confidence of its own keeps the stored one.
    // Since every create persists the model's number, the repair scripts'
    // hard-coded sentinels (0.5, 1) would otherwise overwrite the only record
    // of it — and write a fabricated value into historical NULLs that must
    // stay NULL. A caller that does pass a number still wins.
    const score = confidenceScore ?? null;
    const rows = preserveStatus
      ? await this.sql`
          UPDATE injury_posts
          SET md_review_required = true,
              md_review_reason = ${reason},
              md_review_confidence = COALESCE(${score}, md_review_confidence),
              updated_at = NOW()
          WHERE id = ${id}
          RETURNING *
        `
      : await this.sql`
          UPDATE injury_posts
          SET status = 'PENDING_REVIEW',
              md_review_required = true,
              md_review_reason = ${reason},
              md_review_confidence = COALESCE(${score}, md_review_confidence),
              updated_at = NOW()
          WHERE id = ${id}
          RETURNING *
        `;

    if (rows.length === 0) {
      throw new McpToolError(
        `Post ${id} not found`,
        "Verify the post_id is correct. Use web_list_posts to find valid post IDs.",
      );
    }

    // Insert into md_reviews for admin dashboard
    await this.sql`
      INSERT INTO md_reviews (post_id, reason, status)
      VALUES (${id}, ${reason}, 'PENDING')
    `;

    return normalizePostDates(rows[0] as InjuryPost);
  }

  async listPosts(
    filters: ListPostsFilters,
    limit: number,
    offset: number,
  ): Promise<{ posts: InjuryPost[]; total: number }> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (filters.sport) {
      conditions.push(`sport = $${paramIndex}`);
      values.push(filters.sport);
      paramIndex++;
    }
    if (filters.athlete_name) {
      conditions.push(`athlete_name ILIKE $${paramIndex}`);
      values.push(`%${filters.athlete_name}%`);
      paramIndex++;
    }
    if (filters.content_type) {
      conditions.push(`content_type = $${paramIndex}`);
      values.push(filters.content_type);
      paramIndex++;
    }
    if (filters.status) {
      conditions.push(`status = $${paramIndex}`);
      values.push(filters.status);
      paramIndex++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const countQuery = `SELECT COUNT(*) as total FROM injury_posts ${whereClause}`;
    const countRows = await this.sql(countQuery, values);
    const total = parseInt(String(countRows[0].total), 10);

    const dataQuery = `
      SELECT * FROM injury_posts
      ${whereClause}
      ORDER BY created_at DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;
    const dataValues = [...values, limit, offset];
    const rows = await this.sql(dataQuery, dataValues);

    return {
      posts: (rows as InjuryPost[]).map(normalizePostDates),
      total,
    };
  }

  // ── Bulk Admin ───────────────────────────────────────────────────────
  async getTableCounts(): Promise<{ injury_posts: number; md_reviews: number }> {
    const rows = await this.sql`
      SELECT
        (SELECT COUNT(*)::int FROM injury_posts) AS injury_posts_count,
        (SELECT COUNT(*)::int FROM md_reviews) AS md_reviews_count
    `;
    const row = rows[0] as { injury_posts_count: number; md_reviews_count: number };
    return { injury_posts: row.injury_posts_count, md_reviews: row.md_reviews_count };
  }

  async purgeAllPosts(): Promise<number> {
    const rows = await this.sql`DELETE FROM injury_posts RETURNING id`;
    return rows.length;
  }

  // ── MD Reviews ───────────────────────────────────────────────────────
  async listMdReviews(status?: MdReviewStatus): Promise<MdReview[]> {
    const query = `
      SELECT
        r.id, r.post_id, r.reason, r.status, r.reviewer_notes,
        r.created_at, r.reviewed_at,
        p.athlete_name, p.sport, p.headline, p.slug,
        p.superseded_by, sp.slug AS superseding_slug
      FROM md_reviews r
      JOIN injury_posts p ON p.id = r.post_id
      -- LEFT, and a second row of injury_posts: a SUPERSEDED review should link
      -- to the post that published instead, not to its own slug, which the
      -- public site now 404s. Every other review has superseded_by NULL and is
      -- unaffected.
      LEFT JOIN injury_posts sp ON sp.id = p.superseded_by
      ${status ? `WHERE r.status = $1` : ""}
      ORDER BY r.created_at DESC
    `;
    const rows = status
      ? await this.sql(query, [status])
      : await this.sql(query, []);

    return rows as MdReview[];
  }

  // ── Social engagement ────────────────────────────────────────────────
  async getSocialState(key: string): Promise<string | null> {
    const rows = await this.sql`
      SELECT value FROM social_monitor_state WHERE key = ${key}
    `;
    if (rows.length === 0) return null;
    const row = rows[0] as { value: string | null };
    return row.value ?? null;
  }

  async setSocialState(key: string, value: string): Promise<void> {
    await this.sql`
      INSERT INTO social_monitor_state (key, value, updated_at)
      VALUES (${key}, ${value}, NOW())
      ON CONFLICT (key) DO UPDATE SET value = ${value}, updated_at = NOW()
    `;
  }

  // ── Baseline metrics ────────────────────────────────────────────────
  // Upsert on (metric, day): several readings in one day are normal (every
  // redeploy restarts the snapshot loop) and the latest wins.
  async recordMetricSnapshot(input: RecordMetricSnapshotInput): Promise<MetricSnapshot> {
    const detail = input.detail === undefined ? null : JSON.stringify(input.detail);
    const rows = await this.sql`
      INSERT INTO metric_snapshots (metric, day, value, source, detail, recorded_at)
      VALUES (
        ${input.metric},
        COALESCE(${input.day ?? null}::date, (NOW() AT TIME ZONE 'UTC')::date),
        ${input.value},
        ${input.source},
        ${detail}::jsonb,
        NOW()
      )
      ON CONFLICT (metric, day) DO UPDATE SET
        value = EXCLUDED.value,
        source = EXCLUDED.source,
        detail = EXCLUDED.detail,
        recorded_at = NOW()
      RETURNING metric, to_char(day, 'YYYY-MM-DD') AS day, value, source, detail, recorded_at
    `;
    return rows[0] as MetricSnapshot;
  }

  async listMetricSnapshots(metric?: MetricName, since?: string): Promise<MetricSnapshot[]> {
    const rows = await this.sql`
      SELECT metric, to_char(day, 'YYYY-MM-DD') AS day, value, source, detail, recorded_at
      FROM metric_snapshots
      WHERE (${metric ?? null}::text IS NULL OR metric = ${metric ?? null})
        AND (${since ?? null}::date IS NULL OR day >= ${since ?? null}::date)
      ORDER BY metric, day
    `;
    return rows as MetricSnapshot[];
  }

  // Counts only a click on a PUBLISHED post that exists. The route is public
  // and unauthenticated, so without the EXISTS any slug-shaped string would
  // mint a row; and a PENDING_REVIEW page is reachable by slug (the MD's own
  // preview clicks) but has reached no audience.
  async incrementCtaClick(postSlug: string, link: CtaLink): Promise<{ counted: boolean }> {
    const rows = await this.sql`
      INSERT INTO cta_click_daily (day, post_slug, link, clicks)
      SELECT (NOW() AT TIME ZONE 'UTC')::date, ${postSlug}, ${link}, 1
      WHERE EXISTS (
        SELECT 1 FROM injury_posts WHERE slug = ${postSlug} AND status = 'PUBLISHED'
      )
      ON CONFLICT (day, post_slug, link) DO UPDATE SET clicks = cta_click_daily.clicks + 1
      RETURNING clicks
    `;
    return { counted: rows.length > 0 };
  }

  async listCtaClicks(since?: string): Promise<CtaClickSummary> {
    const rows = (await this.sql`
      SELECT to_char(day, 'YYYY-MM-DD') AS day, post_slug, link, clicks
      FROM cta_click_daily
      WHERE (${since ?? null}::date IS NULL OR day >= ${since ?? null}::date)
      ORDER BY day, post_slug, link
    `) as CtaClickRow[];
    return summarizeCtaClicks(rows);
  }

  async checkMentionProcessed(platform: string, mentionId: string): Promise<boolean> {
    const rows = await this.sql`
      SELECT id FROM processed_mentions
      WHERE platform = ${platform} AND mention_id = ${mentionId}
      LIMIT 1
    `;
    return rows.length > 0;
  }

  async insertProcessedMention(data: InsertProcessedMentionInput): Promise<{ id: string }> {
    const rows = await this.sql`
      INSERT INTO processed_mentions (
        platform, mention_id, author_handle, author_follower_count,
        mention_text, intent, intent_confidence, action_taken,
        reply_content, reply_post_id, raw_payload
      ) VALUES (
        ${data.platform}, ${data.mention_id}, ${data.author_handle},
        ${data.author_follower_count ?? null}, ${data.mention_text},
        ${data.intent}, ${data.intent_confidence ?? null}, ${data.action_taken},
        ${data.reply_content ?? null}, ${data.reply_post_id ?? null},
        ${data.raw_payload ? JSON.stringify(data.raw_payload) : null}
      )
      ON CONFLICT (platform, mention_id) DO NOTHING
      RETURNING id
    `;
    const id = rows[0] ? (rows[0] as { id: string }).id : "duplicate";
    return { id };
  }

  async insertPendingCorrection(data: InsertPendingCorrectionInput): Promise<{ id: string }> {
    const rows = await this.sql`
      INSERT INTO pending_corrections (
        original_post_id, mention_id, platform,
        correction_field, old_value, new_value, submitted_by_handle
      ) VALUES (
        ${data.original_post_id ?? null}, ${data.mention_id}, ${data.platform},
        ${data.correction_field}, ${data.old_value}, ${data.new_value},
        ${data.submitted_by_handle}
      )
      RETURNING id
    `;
    return { id: (rows[0] as { id: string }).id };
  }

  async listPendingCorrections(status?: string): Promise<PendingCorrection[]> {
    const rows = status
      ? await this.sql`
          SELECT * FROM pending_corrections
          WHERE status = ${status}
          ORDER BY submitted_at DESC
        `
      : await this.sql`
          SELECT * FROM pending_corrections
          ORDER BY submitted_at DESC
        `;
    return rows as PendingCorrection[];
  }

  // ── Teams & players ──────────────────────────────────────────────────
  // The ESPN branch clears left_coverage_at (migration 018). A club reappearing
  // in the feed is PRESENCE, which is trustworthy, and clearing on presence is
  // what makes promotion self-heal — without it, relegation would be a one-way
  // door and we would have traded a stale-club bug for a permanently-hidden-club
  // bug. The reverse is never automated: fetchTeams returns [] on any error, so
  // absence is not evidence. Deliberately NOT mirrored in the no-ESPN branch —
  // a hand-entered club must not re-enter coverage as a side effect of a partial
  // upsert. Setting the flag is web_set_team_coverage's job alone.
  async upsertTeam(input: UpsertTeamInput): Promise<Team> {
    if (input.espn_team_id) {
      const rows = await this.sql`
        INSERT INTO teams (
          sport, espn_team_id, name, abbreviation, location, display_name, conference, last_synced_at, updated_at
        ) VALUES (
          ${input.sport}, ${input.espn_team_id}, ${input.name},
          ${input.abbreviation ?? null}, ${input.location ?? null},
          ${input.display_name ?? null}, ${input.conference ?? null},
          NOW(), NOW()
        )
        ON CONFLICT (sport, espn_team_id) DO UPDATE SET
          name = EXCLUDED.name,
          abbreviation = EXCLUDED.abbreviation,
          location = EXCLUDED.location,
          display_name = EXCLUDED.display_name,
          conference = COALESCE(EXCLUDED.conference, teams.conference),
          left_coverage_at = NULL,
          last_synced_at = NOW(),
          updated_at = NOW()
        RETURNING *
      `;
      return rows[0] as Team;
    }
    // No ESPN id (hand-entered or non-ESPN-sourced team). Upsert on
    // (sport, lower(btrim(name))), arbitrated by the partial unique index from
    // migration 017:
    //   uniq_teams_sport_name_no_espn ON teams (sport, lower(btrim(name)))
    //     WHERE espn_team_id IS NULL
    // The conflict target below must repeat that expression and that predicate
    // verbatim — a mismatch is 42P10 at runtime, not a type error.
    //
    // Every optional column is COALESCEd here, unlike the ESPN branch above.
    // That branch consumes a complete record from the teams endpoint, so
    // overwriting is a correct full refresh that lets a rebrand propagate. This
    // input is partial by construction — abbreviation, location, display_name
    // and conference are all optional on the tool schema — so an outright
    // overwrite would let a minimal {sport, name} call blank out fields a
    // richer earlier call had populated. That would be data loss on a tool
    // annotated destructiveHint: false.
    //
    // name is not COALESCEd: it is NOT NULL and z.string().min(1), so
    // EXCLUDED.name is never null. Under a normalized arbiter this line is a
    // casing/whitespace canonicalizer — the key is unchanged, so the row never
    // moves out of its own index slot.
    //
    // espn_team_id is never written: setting it would lift the row out of the
    // partial index that arbitrates it, so the next call would insert a twin.
    const rows = await this.sql`
      INSERT INTO teams (sport, name, abbreviation, location, display_name, conference, last_synced_at, updated_at)
      VALUES (
        ${input.sport}, ${input.name}, ${input.abbreviation ?? null},
        ${input.location ?? null}, ${input.display_name ?? null},
        ${input.conference ?? null}, NOW(), NOW()
      )
      ON CONFLICT (sport, lower(btrim(name))) WHERE espn_team_id IS NULL DO UPDATE SET
        name = EXCLUDED.name,
        abbreviation = COALESCE(EXCLUDED.abbreviation, teams.abbreviation),
        location = COALESCE(EXCLUDED.location, teams.location),
        display_name = COALESCE(EXCLUDED.display_name, teams.display_name),
        conference = COALESCE(EXCLUDED.conference, teams.conference),
        last_synced_at = NOW(),
        updated_at = NOW()
      RETURNING *
    `;
    return rows[0] as Team;
  }

  async upsertPlayer(input: UpsertPlayerInput): Promise<Player> {
    const normalized = normalizePlayerName(input.full_name);
    if (input.espn_athlete_id) {
      const rows = await this.sql`
        INSERT INTO players (
          sport, espn_athlete_id, full_name, normalized_name, current_team_id,
          position, jersey, prominence_tier, prominence_source, salary,
          last_synced_at, updated_at
        ) VALUES (
          ${input.sport}, ${input.espn_athlete_id}, ${input.full_name}, ${normalized},
          ${input.current_team_id ?? null}, ${input.position ?? null},
          ${input.jersey ?? null}, ${input.prominence_tier ?? null},
          ${input.prominence_source ?? null}, ${input.salary ?? null}, NOW(), NOW()
        )
        ON CONFLICT (sport, espn_athlete_id) DO UPDATE SET
          full_name = EXCLUDED.full_name,
          normalized_name = EXCLUDED.normalized_name,
          current_team_id = COALESCE(EXCLUDED.current_team_id, players.current_team_id),
          position = COALESCE(EXCLUDED.position, players.position),
          jersey = COALESCE(EXCLUDED.jersey, players.jersey),
          prominence_tier = COALESCE(EXCLUDED.prominence_tier, players.prominence_tier),
          prominence_source = COALESCE(EXCLUDED.prominence_source, players.prominence_source),
          -- Argument order is load-bearing: EXCLUDED first, existing second.
          -- ESPN omits contract for ~32% of NFL and ~26% of NBA athletes, and
          -- for every soccer athlete, so roster-sync legitimately sends no
          -- salary on most rows. Transposed -- or written as a bare assignment
          -- from EXCLUDED -- every 6h cycle would wipe a known salary back to
          -- NULL and silently demote that athlete to the flat default.
          salary = COALESCE(EXCLUDED.salary, players.salary),
          last_synced_at = NOW(),
          updated_at = NOW()
        RETURNING *
      `;
      return rows[0] as Player;
    }
    // No ESPN id (override-list player). Upsert on (sport, normalized_name).
    const existing = await this.sql`
      SELECT * FROM players
      WHERE sport = ${input.sport} AND normalized_name = ${normalized}
      LIMIT 1
    `;
    if (existing.length > 0) {
      const id = (existing[0] as Player).id;
      const rows = await this.sql`
        UPDATE players SET
          prominence_tier = COALESCE(${input.prominence_tier ?? null}, prominence_tier),
          prominence_source = COALESCE(${input.prominence_source ?? null}, prominence_source),
          salary = COALESCE(${input.salary ?? null}, salary),
          updated_at = NOW()
        WHERE id = ${id}
        RETURNING *
      `;
      return rows[0] as Player;
    }
    const rows = await this.sql`
      INSERT INTO players (
        sport, full_name, normalized_name, current_team_id,
        position, jersey, prominence_tier, prominence_source, salary,
        last_synced_at, updated_at
      ) VALUES (
        ${input.sport}, ${input.full_name}, ${normalized},
        ${input.current_team_id ?? null}, ${input.position ?? null},
        ${input.jersey ?? null}, ${input.prominence_tier ?? null},
        ${input.prominence_source ?? null}, ${input.salary ?? null}, NOW(), NOW()
      )
      RETURNING *
    `;
    return rows[0] as Player;
  }

  // Coverage state is the ONLY team field with a manual write path. Everything
  // else on teams is ESPN-authoritative and flows through upsertTeam. A general
  // web_update_team was rejected: it would expose espn_team_id as writable, and
  // writing it lifts a row out of the partial index that arbitrates it so the
  // next upsert inserts a twin (017's documented residual gap, handed to an LLM
  // as an affordance).
  //
  // The COALESCE is what makes idempotentHint honest. callToolWithRetry replays
  // an identical payload on any throw, so a bare NOW() would rewrite the
  // timestamp on every retry and the recorded "when" would drift.
  async setTeamCoverage(teamId: string, inCoverage: boolean): Promise<Team> {
    const rows = await this.sql`
      UPDATE teams
      SET left_coverage_at = CASE
            WHEN ${inCoverage} THEN NULL
            ELSE COALESCE(teams.left_coverage_at, NOW())
          END,
          updated_at = NOW()
      WHERE id = ${teamId}
      RETURNING *
    `;
    if (rows.length === 0) {
      throw new McpToolError(
        `Team ${teamId} not found`,
        "Verify the team id is correct.",
      );
    }
    return rows[0] as Team;
  }

  async listTeams(opts: {
    sport?: string;
    coverage?: "in" | "out" | "all";
    limit?: number;
    offset?: number;
  }): Promise<{ teams: Team[]; total: number; has_more: boolean; next_offset: number }> {
    const coverage = opts.coverage ?? "in";
    const limit = opts.limit ?? 100;
    const offset = opts.offset ?? 0;
    const sport = opts.sport ?? null;
    const rows = await this.sql`
      SELECT *, count(*) OVER () AS total_count
      FROM teams
      WHERE (${sport}::text IS NULL OR sport = ${sport})
        AND (
          ${coverage} = 'all'
          OR (${coverage} = 'in' AND left_coverage_at IS NULL)
          OR (${coverage} = 'out' AND left_coverage_at IS NOT NULL)
        )
      ORDER BY sport, name
      LIMIT ${limit} OFFSET ${offset}
    `;
    const total = rows.length > 0 ? Number((rows[0] as { total_count: string }).total_count) : 0;
    const teams = rows.map((r) => {
      const { total_count: _drop, ...team } = r as Record<string, unknown>;
      return team as unknown as Team;
    });
    return {
      teams,
      total,
      has_more: offset + teams.length < total,
      next_offset: offset + teams.length,
    };
  }

  // Unlike resolvePlayer this returns espn_athlete_id, which the reconcile
  // script needs to probe ESPN's athlete endpoint. Coverage defaults to "all"
  // here (not "in") because every caller is diagnostic tooling whose whole job
  // is inspecting the rows resolvePlayer hides.
  //
  // Note the coverage filter uses the same null-test semantics as resolvePlayer:
  // "in" therefore also admits players with no team at all.
  async listPlayers(opts: {
    sport?: string;
    team_id?: string;
    coverage?: "in" | "out" | "all";
    limit?: number;
    offset?: number;
  }): Promise<{ players: Player[]; total: number; has_more: boolean; next_offset: number }> {
    const coverage = opts.coverage ?? "all";
    const limit = opts.limit ?? 100;
    const offset = opts.offset ?? 0;
    const sport = opts.sport ?? null;
    const teamId = opts.team_id ?? null;
    const rows = await this.sql`
      SELECT p.id, p.sport, p.espn_athlete_id, p.full_name, p.normalized_name,
             p.current_team_id, p.position, p.jersey, p.prominence_tier,
             p.prominence_source, p.salary, p.last_synced_at, p.retired_at,
             count(*) OVER () AS total_count
      FROM players p
      LEFT JOIN teams t ON t.id = p.current_team_id
      WHERE (${sport}::text IS NULL OR p.sport = ${sport})
        AND (${teamId}::uuid IS NULL OR p.current_team_id = ${teamId}::uuid)
        AND (
          ${coverage} = 'all'
          OR (${coverage} = 'in' AND t.left_coverage_at IS NULL)
          OR (${coverage} = 'out' AND t.left_coverage_at IS NOT NULL)
        )
      ORDER BY p.full_name
      LIMIT ${limit} OFFSET ${offset}
    `;
    const total = rows.length > 0 ? Number((rows[0] as { total_count: string }).total_count) : 0;
    const players = rows.map((r) => {
      const { total_count: _drop, ...player } = r as Record<string, unknown>;
      return player as unknown as Player;
    });
    return {
      players,
      total,
      has_more: offset + players.length < total,
      next_offset: offset + players.length,
    };
  }

  async setPlayerProminence(
    playerId: string,
    tier: number,
    source: string,
  ): Promise<Player> {
    const rows = await this.sql`
      UPDATE players
      SET prominence_tier = ${tier},
          prominence_source = ${source},
          updated_at = NOW()
      WHERE id = ${playerId}
      RETURNING *
    `;
    if (rows.length === 0) {
      throw new McpToolError(
        `Player ${playerId} not found`,
        "Verify the player id is correct.",
      );
    }
    return rows[0] as Player;
  }

  // Resolves to the canonical player record we are willing to PUBLISH about, so
  // players on out-of-coverage clubs are withheld (migration 018).
  //
  // "AND t.left_coverage_at IS NULL" lives in WHERE, and must stay there. Two
  // things about it look wrong and are not:
  //
  //  1. It is a null-TEST, not a comparison, so it never yields UNKNOWN. Under
  //     the LEFT JOIN a player with no team at all gets an all-NULL t.* row and
  //     NULL IS NULL is TRUE, so teamless players stay resolvable. Production
  //     had 30 of them (27 NFL, 3 NBA). No COALESCE and no "t.id IS NULL OR ..."
  //     is needed; adding one is harmless noise, removing the predicate is not.
  //  2. Moving it into the LEFT JOIN's ON clause would NOT filter the player
  //     out — it would suppress the join and return them with a null team, which
  //     silently converts a hidden-by-design row into an unverifiable one. That
  //     is a semantic change no type checker catches, so tests/web.test.ts pins
  //     the predicate's absence from the ON clause.
  //
  // Unconditional, with no include_out_of_coverage escape hatch: this tool is
  // LLM-facing and an optional flag that disables the guard will eventually be
  // set by a model reasoning that it needs more results. Callers that genuinely
  // need those rows (the seasonal reconcile script) use web_list_players.
  //
  // Filtering here happens BEFORE the LIMIT 5, so excluding an out-of-coverage
  // duplicate can turn confidence 'ambiguous' back into 'normalized'. That is
  // intended: the remaining row is the only one we would publish about.
  //
  // Deliberately does NOT select salary, unlike listPlayers. The asymmetry is
  // intentional, not an oversight: this is the per-event publish-path lookup,
  // and the only salary consumer reads a whole-table snapshot on its own 6h
  // TTL (agents/src/agents/injury-intelligence/salary-snapshot.ts). Adding
  // salary here would put a column on the hot path that nothing reads.
  //
  // espnAthleteId, when supplied, is tried FIRST and the name is only consulted
  // if it finds nothing. The id is the stronger key in exactly the case names
  // are weakest: two different fighters really are both called "Bruno Silva",
  // and a name-only lookup returns them as 'ambiguous' forever, which drops the
  // caller onto its degraded path with no way out. Sources that carry an id
  // (ESPN's news categories tag one per athlete) should pass it; sources that
  // do not are unaffected, since the parameter is optional and the fallback is
  // the original query verbatim.
  //
  // The id path repeats the same LEFT JOIN + WHERE-clause coverage predicate
  // rather than sharing a helper: the two queries are tagged template literals
  // and the predicate's POSITION is the thing under test (see the note above),
  // so it has to be visible in each one.
  async resolvePlayer(
    name: string,
    sport?: string,
    espnAthleteId?: string,
  ): Promise<ResolvedPlayer | null> {
    if (espnAthleteId) {
      const byId = sport
        ? await this.sql`
            SELECT
              p.id AS player_id, p.full_name, p.position, p.prominence_tier,
              p.current_team_id, t.name AS current_team_name, t.abbreviation AS current_team_abbreviation,
              t.last_synced_at AS current_team_synced_at,
              p.retired_at
            FROM players p
            LEFT JOIN teams t ON t.id = p.current_team_id
            WHERE p.sport = ${sport} AND p.espn_athlete_id = ${espnAthleteId}
              AND p.retired_at IS NULL
              AND t.left_coverage_at IS NULL
            LIMIT 5
          `
        : await this.sql`
            SELECT
              p.id AS player_id, p.full_name, p.position, p.prominence_tier,
              p.current_team_id, t.name AS current_team_name, t.abbreviation AS current_team_abbreviation,
              t.last_synced_at AS current_team_synced_at,
              p.retired_at
            FROM players p
            LEFT JOIN teams t ON t.id = p.current_team_id
            WHERE p.espn_athlete_id = ${espnAthleteId}
              AND p.retired_at IS NULL
              AND t.left_coverage_at IS NULL
            LIMIT 5
          `;
      if (byId.length > 0) {
        const first = byId[0] as Omit<ResolvedPlayer, "confidence" | "match_count">;
        // 'exact' rather than 'normalized': nothing was normalized, and callers
        // that treat 'ambiguous' as a degraded signal should see that this match
        // did not go through name matching at all. UNIQUE (sport, espn_athlete_id)
        // means the sport-scoped form can only ever return one row; the
        // sportless form is left able to report ambiguity rather than pick.
        return {
          ...first,
          confidence: byId.length > 1 ? "ambiguous" : "exact",
          match_count: byId.length,
        };
      }
    }

    const normalized = normalizePlayerName(name);
    const rows = sport
      ? await this.sql`
          SELECT
            p.id AS player_id, p.full_name, p.position, p.prominence_tier,
            p.current_team_id, t.name AS current_team_name, t.abbreviation AS current_team_abbreviation,
            t.last_synced_at AS current_team_synced_at,
            p.retired_at
          FROM players p
          LEFT JOIN teams t ON t.id = p.current_team_id
          WHERE p.sport = ${sport} AND p.normalized_name = ${normalized}
            AND p.retired_at IS NULL
            AND t.left_coverage_at IS NULL
          LIMIT 5
        `
      : await this.sql`
          SELECT
            p.id AS player_id, p.full_name, p.position, p.prominence_tier,
            p.current_team_id, t.name AS current_team_name, t.abbreviation AS current_team_abbreviation,
            t.last_synced_at AS current_team_synced_at,
            p.retired_at
          FROM players p
          LEFT JOIN teams t ON t.id = p.current_team_id
          WHERE p.normalized_name = ${normalized}
            AND p.retired_at IS NULL
            AND t.left_coverage_at IS NULL
          LIMIT 5
        `;

    if (rows.length === 0) return null;
    const first = rows[0] as Omit<ResolvedPlayer, "confidence" | "match_count">;
    const confidence: ResolvedPlayer["confidence"] =
      rows.length > 1 ? "ambiguous" : "normalized";
    return {
      ...first,
      confidence,
      match_count: rows.length,
    };
  }

  // ── Post corrections (legacy fact sweep) ─────────────────────────────
  async applyCorrection(
    postId: string,
    field: string,
    newValue: string,
    note: string,
  ): Promise<{ post: InjuryPost; previous_value: string | null }> {
    // Allowlist: only fields safe to programmatically correct.
    const allowed = new Set([
      "team",
      "injury_type",
      "injury_severity",
      "team_timeline_weeks",
    ]);
    if (!allowed.has(field)) {
      throw new McpToolError(
        `Field '${field}' is not correctable`,
        `Allowed: ${Array.from(allowed).join(", ")}`,
      );
    }

    const beforeRows = await this.sql`
      SELECT * FROM injury_posts WHERE id = ${postId}
    `;
    if (beforeRows.length === 0) {
      throw new McpToolError(`Post ${postId} not found`, "Verify the post_id.");
    }
    const before = beforeRows[0] as Record<string, unknown>;
    const previousValue = before[field] != null ? String(before[field]) : null;

    // Visible note appended to the public clinical_summary; the existing copy
    // never gets silently overwritten.
    const today = new Date().toISOString().slice(0, 10);
    const updateNote = `\n\nUpdated on ${today}: ${note}`;
    const newSummary = `${String(before.clinical_summary ?? "")}${updateNote}`;

    // Dynamic UPDATE so we can target the right column.
    const query = `
      UPDATE injury_posts
      SET ${field} = $1,
          clinical_summary = $2,
          corrected_at = NOW(),
          correction_count = correction_count + 1,
          version = version + 1,
          updated_at = NOW()
      WHERE id = $3
      RETURNING *
    `;
    const rows = await this.sql(query, [newValue, newSummary, postId]);
    return {
      post: normalizePostDates(rows[0] as InjuryPost),
      previous_value: previousValue,
    };
  }

  /**
   * Replace the text of a PUBLISHED post, with a public note on top.
   *
   * applyCorrection only appends a line at the bottom, which is no use when the
   * article itself is wrong: the reader meets every false sentence first.
   *
   * One statement does everything. `prev` locks the row only while it is still
   * PUBLISHED at the expected version; the update and the audit row both read
   * from it, so neither can land without the other and a repeat call matches
   * nothing. The audit payload holds the whole previous row, not a hash, because
   * it is the only surviving copy of what was published.
   *
   * slug, status, the social ids, created_at and every md_review column are not
   * in the SET list. updated_at moves; nothing re-posts on it (the agents'
   * ApprovalSync ages a row on created_at and skips any row with a social id).
   */
  async correctPublishedPost(input: CorrectPublishedPostInput): Promise<CorrectPublishedPostResult> {
    const user = assertNamedPhysician(await this.getUser(input.corrector_user_id), input.corrector_user_id);

    const beforeRows = await this.sql`SELECT * FROM injury_posts WHERE id = ${input.post_id}`;
    if (beforeRows.length === 0) {
      throw new McpToolError(`Post ${input.post_id} not found`, "Verify the post_id.");
    }
    const before = beforeRows[0] as InjuryPost;
    if (before.status !== "PUBLISHED") {
      throw new McpToolError(
        `Post ${input.post_id} is ${before.status}, not PUBLISHED`,
        "This tool corrects what an audience has already read. Edit a queued post in the review UI.",
      );
    }
    if (before.version !== input.expected_version) {
      throw new McpToolError(
        `Post ${input.post_id} is at version ${before.version}, not ${input.expected_version}`,
        "The correction may already have been applied, or the post changed. Re-read it with web_get_post before retrying.",
      );
    }
    // The merged window, since either bound may be left at its stored value.
    const minWeeks = input.return_to_play_min_weeks ?? before.return_to_play_min_weeks;
    const maxWeeks = input.return_to_play_max_weeks ?? before.return_to_play_max_weeks;
    if (minWeeks != null && maxWeeks != null && minWeeks > maxWeeks) {
      throw new McpToolError(
        `Return window ${minWeeks}-${maxWeeks} weeks is inverted`,
        "return_to_play_min_weeks must not exceed return_to_play_max_weeks.",
      );
    }

    const summary = `${input.correction_note}\n\n${input.clinical_summary ?? before.clinical_summary}`;

    const rows = await this.sql`
      WITH prev AS (
        SELECT * FROM injury_posts
        WHERE id = ${input.post_id} AND status = 'PUBLISHED' AND version = ${input.expected_version}
        FOR UPDATE
      ),
      u AS (
        UPDATE injury_posts p SET
          headline = COALESCE(${input.headline ?? null}::text, p.headline),
          clinical_summary = ${summary},
          injury_type = COALESCE(${input.injury_type ?? null}::text, p.injury_type),
          injury_date = COALESCE(${input.injury_date ?? null}::date, p.injury_date),
          return_to_play_min_weeks = COALESCE(${input.return_to_play_min_weeks ?? null}::int, p.return_to_play_min_weeks),
          return_to_play_max_weeks = COALESCE(${input.return_to_play_max_weeks ?? null}::int, p.return_to_play_max_weeks),
          rtp_probability_week_2 = COALESCE(${input.rtp_probability_week_2 ?? null}::numeric, p.rtp_probability_week_2),
          rtp_probability_week_4 = COALESCE(${input.rtp_probability_week_4 ?? null}::numeric, p.rtp_probability_week_4),
          rtp_probability_week_8 = COALESCE(${input.rtp_probability_week_8 ?? null}::numeric, p.rtp_probability_week_8),
          corrected_at = NOW(),
          correction_count = p.correction_count + 1,
          version = p.version + 1,
          updated_at = NOW()
        FROM prev
        WHERE p.id = prev.id
        RETURNING p.*
      ),
      a AS (
        INSERT INTO audit_log (actor, actor_id, entity_type, entity_id, action, payload)
        SELECT 'md', ${input.corrector_user_id}, 'injury_post', prev.id, 'published_post_corrected',
          jsonb_build_object(
            'corrected_by', ${user.name}::text,
            'correction_note', ${input.correction_note}::text,
            'previous', to_jsonb(prev),
            'corrected', to_jsonb(u)
          )
        FROM prev JOIN u ON u.id = prev.id
        RETURNING id
      )
      SELECT u.*, (SELECT id FROM a) AS audit_id FROM u
    `;
    if (rows.length === 0) {
      throw new McpToolError(
        `Post ${input.post_id} changed concurrently`,
        "Nothing was written. Re-read it with web_get_post and retry.",
      );
    }
    const { audit_id, ...post } = rows[0] as InjuryPost & { audit_id: string };
    return {
      post: normalizePostDates(post as InjuryPost),
      previous: normalizePostDates(before),
      audit_id,
    };
  }

  // ── Injury entities ──────────────────────────────────────────────────
  async findMatchingEntity(input: FindMatchingEntityInput): Promise<MatchingEntityResult> {
    const recencyDays = input.recency_days ?? 21;
    const bodyPart = input.body_part?.toLowerCase() ?? null;
    const laterality = input.laterality ?? null;
    const injuryType = input.injury_type?.toLowerCase() ?? null;

    // Body-part match is exact (lowercased). Laterality match: UNSPECIFIED
    // ↔ anything, else exact. Injury-type match: substring (covers
    // "ACL tear" vs "ACL reconstruction").
    const rows = await this.sql`
      SELECT e.id, e.canonical_post_id, e.body_part, e.laterality, e.injury_type,
             u.update_kind AS last_update_kind,
             u.severity_at_time AS last_severity,
             u.team_timeline_weeks AS last_team_weeks
      FROM injury_entities e
      LEFT JOIN LATERAL (
        SELECT update_kind, severity_at_time, team_timeline_weeks
        FROM injury_updates
        WHERE entity_id = e.id
        ORDER BY created_at DESC
        LIMIT 1
      ) u ON true
      WHERE e.player_id = ${input.player_id}
        AND e.status = 'ACTIVE'
        AND e.last_updated_at >= NOW() - (${recencyDays} || ' days')::interval
        AND (
          ${bodyPart}::text IS NULL
          OR e.body_part IS NULL
          OR LOWER(e.body_part) = ${bodyPart}
        )
        AND (
          ${laterality}::text IS NULL
          OR e.laterality = 'UNSPECIFIED'
          OR ${laterality} = 'UNSPECIFIED'
          OR e.laterality = ${laterality}
        )
        AND (
          ${injuryType}::text IS NULL
          OR e.injury_type IS NULL
          OR LOWER(e.injury_type) LIKE '%' || ${injuryType} || '%'
          OR ${injuryType} LIKE '%' || LOWER(e.injury_type) || '%'
        )
      ORDER BY e.last_updated_at DESC
      LIMIT 5
    `;

    if (rows.length === 0) {
      return {
        matched: false,
        entity_id: null,
        canonical_post_id: null,
        body_part: null,
        laterality: null,
        injury_type: null,
        last_update_kind: null,
        last_severity: null,
        last_team_weeks: null,
        match_count: 0,
      };
    }
    const first = rows[0] as Record<string, unknown>;
    return {
      matched: true,
      entity_id: first.id as string,
      canonical_post_id: (first.canonical_post_id as string | null) ?? null,
      body_part: (first.body_part as string | null) ?? null,
      laterality: (first.laterality as Laterality | null) ?? null,
      injury_type: (first.injury_type as string | null) ?? null,
      last_update_kind: (first.last_update_kind as UpdateKind | null) ?? null,
      last_severity: (first.last_severity as string | null) ?? null,
      last_team_weeks: (first.last_team_weeks as number | null) ?? null,
      match_count: rows.length,
    };
  }

  async getEntityForPost(postId: string): Promise<InjuryEntity | null> {
    // Look up the entity that has this post as its canonical, OR the entity
    // whose timeline includes this post via injury_updates.
    const rows = await this.sql`
      SELECT e.*
      FROM injury_entities e
      WHERE e.canonical_post_id = ${postId}
      UNION
      SELECT e.*
      FROM injury_entities e
      JOIN injury_updates u ON u.entity_id = e.id
      WHERE u.post_id = ${postId}
      LIMIT 1
    `;
    return rows[0] ? normalizeEntityDates(rows[0] as InjuryEntity) : null;
  }

  async getEntity(entityId: string): Promise<InjuryEntity | null> {
    const rows = await this.sql`
      SELECT * FROM injury_entities WHERE id = ${entityId} LIMIT 1
    `;
    return rows[0] ? normalizeEntityDates(rows[0] as InjuryEntity) : null;
  }

  // The most recent PUBLISHED desk_post for an entity, if any. This is the
  // lookup Return Watch needs (sidelineiq-agents) to decide whether new
  // injury_updates activity on an entity is worth surfacing as a
  // RETURN_WATCH_UPDATE candidate — no other existing tool answers
  // "does this entity have a live Injury Desk post" by entity_id.
  async getPublishedDeskPostForEntity(entityId: string): Promise<DeskPost | null> {
    const rows = await this.sql`
      SELECT * FROM desk_posts
      WHERE entity_id = ${entityId} AND status = 'PUBLISHED'
      ORDER BY published_at DESC LIMIT 1
    `;
    return rows.length > 0 ? (rows[0] as DeskPost) : null;
  }

  async listInjuryUpdates(entityId: string): Promise<InjuryUpdate[]> {
    const rows = await this.sql`
      SELECT id, entity_id, post_id, update_kind, severity_at_time,
             team_timeline_weeks, otm_min_weeks, source_url, description, created_at
      FROM injury_updates
      WHERE entity_id = ${entityId}
      ORDER BY created_at DESC
    `;
    return rows as InjuryUpdate[];
  }

  async createInjuryEntity(input: {
    player_id: string;
    body_part?: string;
    laterality?: Laterality;
    injury_type?: string;
    canonical_post_id?: string;
  }): Promise<InjuryEntity> {
    const rows = await this.sql`
      INSERT INTO injury_entities (
        player_id, body_part, laterality, injury_type, canonical_post_id,
        first_reported_at, last_updated_at, updated_at
      ) VALUES (
        ${input.player_id}, ${input.body_part ?? null},
        ${input.laterality ?? 'UNSPECIFIED'}, ${input.injury_type ?? null},
        ${input.canonical_post_id ?? null}, NOW(), NOW(), NOW()
      )
      RETURNING *
    `;
    return normalizeEntityDates(rows[0] as InjuryEntity);
  }

  async appendInjuryUpdate(input: {
    entity_id: string;
    post_id?: string;
    update_kind: UpdateKind;
    severity_at_time?: string;
    team_timeline_weeks?: number;
    otm_min_weeks?: number;
    source_url?: string;
    description?: string;
  }): Promise<InjuryUpdate> {
    const rows = await this.sql`
      INSERT INTO injury_updates (
        entity_id, post_id, update_kind, severity_at_time,
        team_timeline_weeks, otm_min_weeks, source_url, description
      ) VALUES (
        ${input.entity_id}, ${input.post_id ?? null}, ${input.update_kind},
        ${input.severity_at_time ?? null}, ${input.team_timeline_weeks ?? null},
        ${input.otm_min_weeks ?? null}, ${input.source_url ?? null},
        ${input.description ?? null}
      )
      RETURNING *
    `;
    // Bump entity's last_updated_at so future recency window matches.
    await this.sql`
      UPDATE injury_entities SET last_updated_at = NOW(), updated_at = NOW()
      WHERE id = ${input.entity_id}
    `;
    return rows[0] as InjuryUpdate;
  }

  // ── Injury threads (migration 014) ───────────────────────────────────
  // Persist resolved dates / provenance / projection onto the thread. Every
  // field is COALESCE'd against the current value, so omitting a field leaves
  // it untouched (the pre-OTM loop, the post-publish projection patch, and MD
  // manual entry all call this with different subsets). needs_date_review is
  // auto-derived from confidence ('unknown' → needs review) unless the caller
  // sets it explicitly, or omitted entirely to keep the current value.
  //
  // canonical_post_id is the one field whose COALESCE runs the other way: it is
  // a backfill of a NULL, not an update. Entities created pre-publish by the
  // Injury Thread Manager have no canonical post yet, so the first post to land
  // fills it. An already-set canonical is never overwritten — otherwise a thread
  // would get repointed at its most recent follow-up instead of its origin.
  async updateThreadDates(input: {
    entity_id: string;
    injury_date?: string;
    injury_date_confidence?: DateConfidence;
    surgery_date?: string;
    surgery_confirmed?: boolean;
    date_resolution_sources?: DateResolutionSource[];
    otm_projection?: OtmProjection;
    canonical_post_id?: string;
    needs_date_review?: boolean;
    /**
     * Who is writing. Mirrors closeThread's `closed_by`: any value other than
     * "system" is recorded as an `md` actor on the re-anchor audit row.
     */
    updated_by?: string;
  }): Promise<InjuryEntity> {
    // Read first — needed for the re-anchor arithmetic and for the audit
    // before-state. Cheap: one indexed lookup by primary key.
    const before = await this.getEntity(input.entity_id);
    if (!before) {
      throw new McpToolError(
        `Injury thread ${input.entity_id} not found`,
        "Verify the entity_id.",
      );
    }

    // ── A human's date outranks a machine's re-derivation ───────────────
    // The UPDATE below is COALESCE(param, column) — param FIRST, so anything a
    // caller supplies overwrites what is stored. (canonical_post_id two lines
    // further down is inverted on purpose; injury_date never was.) The agents
    // poller calls this on every cycle that reaches resolveThreadAndDates,
    // carrying a freshly resolved date, so an MD who corrected a date by hand
    // watched it revert on the next pass-through cycle.
    //
    // Thread 83951acd took four corrections and four reverts in three days,
    // one of them seven minutes after the edit, flipping 2025-12-14 back to
    // 2024-12-14 and re-anchoring the projected return into the past. Both
    // symptoms the MD reported — "the date won't stick" and "the post is off by
    // a year" — were this one line of SQL.
    //
    // The MD's value is the only one here backed by a person who read the case,
    // so a system write never overrides it. An MD can always correct their own
    // correction: the guard keys on WHO is writing, not on what.
    const storedIsMdManual = (before.date_resolution_sources ?? []).some(
      (s) => s?.stage === "md_manual",
    );
    // Mirrors the audit actor derivation below: anything but an explicit
    // non-"system" caller is a machine.
    const callerIsSystem = !input.updated_by || input.updated_by === "system";
    const deferToMd = storedIsMdManual && callerIsSystem;

    // Exactly the fields the MD's date form writes. otm_projection and
    // canonical_post_id are deliberately NOT guarded — they are bookkeeping
    // rather than the date decision, and the poller derives its projection from
    // a thread read-back that now returns the MD's date.
    const dateIn = deferToMd ? undefined : input.injury_date;
    const confidenceIn = deferToMd ? undefined : input.injury_date_confidence;
    const surgeryDateIn = deferToMd ? undefined : input.surgery_date;
    const surgeryConfirmedIn = deferToMd ? undefined : input.surgery_confirmed;
    const sourcesIn = deferToMd ? undefined : input.date_resolution_sources;
    const needsReviewIn = deferToMd ? undefined : input.needs_date_review;

    // Only interesting when the machine actually wanted a DIFFERENT date;
    // re-deriving the same value is the normal, silent case.
    const refusedDate =
      deferToMd &&
      input.injury_date != null &&
      (before.injury_date == null ||
        toIsoDate(input.injury_date) !== toIsoDate(before.injury_date));

    const needsReview =
      needsReviewIn !== undefined
        ? needsReviewIn
        : confidenceIn !== undefined
          ? confidenceIn === "unknown"
          : null; // keep existing

    const sources = sourcesIn ? JSON.stringify(sourcesIn) : null;
    // ── Arithmetic re-anchor ────────────────────────────────────────────
    // projected_return_date is frozen at thread open as injury_date plus the
    // midpoint of the OTM week window. When an MD (or a later resolution)
    // corrects injury_date, that projection silently keeps pointing at the old
    // anchor: Mykel Williams' 34-43w window against a wrong 2026-08-19 anchor
    // projected a 2027-05-15 return for an athlete already nine months post-op.
    // Recompute here — one place covering both the frontend MD edit and the
    // agents poller.
    //
    // OTM is deliberately NOT re-run. The WEEKS are a clinical judgement about
    // the injury and do not change when the calendar anchor is corrected; only
    // the arithmetic does. Re-running would also rewrite published content
    // behind the MD's back.
    const prior = before.otm_projection;
    const injuryDateChanged =
      dateIn != null &&
      (before.injury_date == null ||
        toIsoDate(before.injury_date) !== toIsoDate(dateIn));
    // Number(null) is 0, and 0 is finite — coercing first would treat a
    // null week bound as a real zero and write a projection anchored to half
    // the window. Require actual numbers.
    const isWeek = (v: unknown): v is number =>
      typeof v === "number" && Number.isFinite(v);
    const weeksUsable =
      prior != null && isWeek(prior.min_weeks) && isWeek(prior.max_weeks);
    // A caller-supplied projection wins: it was computed against the very date
    // the caller is writing, so re-deriving it would be a no-op at best.
    const reanchored =
      !input.otm_projection && injuryDateChanged && weeksUsable
        ? {
            ...prior!,
            projected_return_date: addWeeks(
              dateIn!,
              (prior!.min_weeks + prior!.max_weeks) / 2,
            ),
          }
        : null;

    const projection = input.otm_projection
      ? JSON.stringify(input.otm_projection)
      : reanchored
        ? JSON.stringify(reanchored)
        : null;

    const rows = await this.sql`
      UPDATE injury_entities SET
        injury_date = COALESCE(${dateIn ?? null}::date, injury_date),
        injury_date_confidence = COALESCE(${confidenceIn ?? null}, injury_date_confidence),
        surgery_date = COALESCE(${surgeryDateIn ?? null}::date, surgery_date),
        surgery_confirmed = COALESCE(${surgeryConfirmedIn ?? null}::boolean, surgery_confirmed),
        date_resolution_sources = COALESCE(${sources}::jsonb, date_resolution_sources),
        otm_projection = COALESCE(${projection}::jsonb, otm_projection),
        -- Inverted on purpose: column first, param second. Fills only when the
        -- canonical is still NULL; never repoints an established thread.
        canonical_post_id = COALESCE(canonical_post_id, ${input.canonical_post_id ?? null}::uuid),
        needs_date_review = COALESCE(${needsReview}::boolean, needs_date_review),
        last_updated_at = NOW(),
        updated_at = NOW()
      WHERE id = ${input.entity_id}
      RETURNING *
    `;
    if (rows.length === 0) {
      throw new McpToolError(
        `Injury thread ${input.entity_id} not found`,
        "Verify the entity_id.",
      );
    }
    const updated = normalizeEntityDates(rows[0] as InjuryEntity);

    if (refusedDate) {
      // Durable, because the silence is what made this expensive to find: the
      // poller reverted the date with no log line, no audit row and no counter,
      // so from the MD's side the edit simply had not saved.
      console.warn(
        `[Thread] ${input.entity_id} — kept the MD's injury_date ` +
          `${toIsoDate(before.injury_date!)} over a system write of ` +
          `${toIsoDate(input.injury_date!)}. A hand-set date is not re-derived.`,
      );
      // Best-effort, like the supersede sweep: the GUARD is the guarantee, the
      // record of it is not. A failing audit insert must not turn a write that
      // used to succeed into a thrown error on the poller's hot path.
      try {
        await this.auditAppend({
          actor: "system",
          entity_type: "injury_thread",
          entity_id: input.entity_id,
          action: "md_date_write_refused",
          before: { injury_date: before.injury_date ?? null },
          after: { injury_date: before.injury_date ?? null },
          payload: {
            kept_injury_date: toIsoDate(before.injury_date!),
            refused_injury_date: toIsoDate(input.injury_date!),
            refused_confidence: input.injury_date_confidence ?? null,
            reason: "stored date is md_manual; caller is system",
          },
        });
      } catch (err) {
        console.warn(
          `[Thread] ${input.entity_id} — could not record md_date_write_refused: ${String(err)}`,
        );
      }
    }

    if (reanchored) {
      // auditAppend stores before/after only as hashes, so the readable diff
      // has to live in the payload — same as closeThread.
      await this.auditAppend({
        actor:
          input.updated_by && input.updated_by !== "system" ? "md" : "system",
        actor_id: input.updated_by ?? undefined,
        entity_type: "injury_thread",
        entity_id: input.entity_id,
        action: "otm_projection_reanchored",
        before: prior,
        after: reanchored,
        payload: {
          previous_injury_date: before.injury_date ?? null,
          new_injury_date: toIsoDate(dateIn!),
          previous_projected_return_date: prior!.projected_return_date ?? null,
          new_projected_return_date: reanchored.projected_return_date,
          otm_min_weeks: prior!.min_weeks,
          otm_max_weeks: prior!.max_weeks,
          recomputed_from: "stored_otm_projection_weeks",
        },
      });
    }

    return updated;
  }

  // Every PUBLISHED post linked to a thread — through injury_updates or as
  // its canonical post — with the columns the scorer reads. pickScoredWindow
  // chooses among them; the predicate lives there and only there.
  async listPublishedWindows(entityId: string): Promise<PublishedWindowRow[]> {
    const rows = await this.sql`
      SELECT p.id, p.status, p.return_to_play_min_weeks, p.return_to_play_max_weeks,
             p.rtp_confidence, p.created_at
      FROM injury_posts p
      WHERE p.status = 'PUBLISHED'
        AND (
          p.id IN (SELECT u.post_id FROM injury_updates u
                   WHERE u.entity_id = ${entityId} AND u.post_id IS NOT NULL)
          OR p.id = (SELECT e.canonical_post_id FROM injury_entities e WHERE e.id = ${entityId})
        )
      ORDER BY p.created_at ASC, p.id ASC
    `;
    return rows as PublishedWindowRow[];
  }

  // Close a thread when the athlete returns (RESOLVED) or retires (RETIRED),
  // or retract one that should never have existed (VOID, migration 020).
  // RESOLVED/RETIRED compute accuracy_record from the frozen otm_projection vs
  // the actual return; VOID deliberately computes nothing. Idempotent:
  // re-closing a RESOLVED thread recomputes in place.
  async closeThread(input: {
    entity_id: string;
    actual_return_date?: string;
    outcome?: "RESOLVED" | "RETIRED" | "VOID";
    closed_by?: string;
    void_reason?: string;
    return_source?: ReturnSource;
    /** Amendment 1, A1.3. Only a caller that checked the schedule may say. */
    return_censored?: boolean;
  }): Promise<InjuryEntity> {
    const entity = await this.getEntity(input.entity_id);
    if (!entity) {
      throw new McpToolError(
        `Injury thread ${input.entity_id} not found`,
        "Verify the entity_id.",
      );
    }
    const outcome = input.outcome ?? "RESOLVED";
    // Mirrors the audit actor derivation at the bottom of this method: anything
    // but an explicit non-"system" caller is a machine.
    const callerIsSystem = !input.closed_by || input.closed_by === "system";

    // A VOID thread is a retraction — it asserts the injury was never real, so
    // there is nothing to resolve and nothing to score. Closing one RESOLVED
    // would write an accuracy_record against a projection built on a wrong body
    // part or a wrong athlete, which is the exact pollution migration 020 exists
    // to prevent. correctThreadLaterality already refuses VOID for the same
    // reason; this is that guard, one tool over.
    if (entity.status === "VOID") {
      throw new McpToolError(
        `Injury thread ${input.entity_id} is VOID and cannot be closed`,
        "A retracted thread stays retracted. If the athlete really was injured, the next report opens a fresh thread.",
      );
    }

    // Re-closing used to be free: it re-stamped closed_at and recomputed the
    // accuracy_record in place. That is fine when a person does it deliberately
    // and wrong when a machine does it on a timer — the return detector visits
    // the corpus every cycle, and a retry would churn closed_at and the audit
    // trail on threads whose outcome was settled weeks ago. A human may still
    // correct their own close.
    if (entity.status !== "ACTIVE" && callerIsSystem) {
      throw new McpToolError(
        `Injury thread ${input.entity_id} is already ${entity.status}`,
        "A system caller may only close an ACTIVE thread. To change a settled outcome, reopen the thread (web_thread_reopen) or close it as an MD.",
      );
    }
    // VOID says the thread was never a real injury record, so there is nothing
    // to score and no return to stamp. Writing an accuracy_record here would
    // grade a projection built on a wrong body part / wrong athlete and drag
    // the platform's published accuracy down with it — see migration 020.
    const isVoid = outcome === "VOID";
    if (isVoid && input.actual_return_date) {
      throw new McpToolError(
        "actual_return_date is meaningless for outcome VOID",
        "A voided thread never described a real injury, so there is no return to record. Omit actual_return_date, or use outcome RESOLVED if the athlete did return.",
      );
    }
    if (!isVoid && input.void_reason) {
      throw new McpToolError(
        "void_reason is only valid for outcome VOID",
        "Use outcome VOID to retract a thread that should not exist, or drop void_reason.",
      );
    }
    // ── The MD's return date is not re-derived ──────────────────────────
    // Same rule updateThreadDates applies to injury_date, and for the same
    // reason: the physician's value is the only one backed by a person who read
    // the case. It matters more here than there, because a closed thread leaves
    // ACTIVE and no feed event ever visits it again — a machine overwrite of a
    // hand-entered return date is not self-correcting. The guard keys on WHO is
    // writing, so an MD can always correct their own correction.
    const deferToMd = entity.return_source === "md" && callerIsSystem;
    const requestedActual = deferToMd ? undefined : input.actual_return_date;

    // entity dates are already normalized to 'YYYY-MM-DD' by getEntity; the pure
    // service functions accept strings or Dates either way.
    const actualIso = isVoid ? null : resolveActualIso(entity, requestedActual);
    // Non-null for every non-VOID close now: a thread with no otm_projection
    // gets a record saying `scoreable: false` rather than a NULL that reads as
    // "never closed". The old unconditional assignment could also ERASE a good
    // record on a re-close; it no longer can, because this is never null.
    const accuracy = isVoid
      ? null
      : computeAccuracyRecord(entity, actualIso, {
          window: pickScoredWindow(await this.listPublishedWindows(input.entity_id)),
          censored: input.return_censored,
        });
    const voidReason = isVoid ? (input.void_reason ?? null) : null;

    // Only stamp provenance when this call actually supplies a date. An omitted
    // actual_return_date leaves both the date and its source alone (COALESCE).
    const returnSourceIn =
      !isVoid && !deferToMd && input.actual_return_date != null
        ? (input.return_source ?? (callerIsSystem ? "detector" : "md"))
        : null;

    // Interesting only when the machine wanted a DIFFERENT date; re-deriving
    // the same value is the normal, silent case.
    const refusedReturnDate =
      deferToMd &&
      input.actual_return_date != null &&
      (entity.actual_return_date == null ||
        toIsoDate(input.actual_return_date) !== toIsoDate(entity.actual_return_date));

    const rows = await this.sql`
      UPDATE injury_entities SET
        status = ${outcome},
        actual_return_date = COALESCE(${actualIso}::date, actual_return_date),
        return_source = COALESCE(${returnSourceIn}, return_source),
        accuracy_record = ${accuracy ? JSON.stringify(accuracy) : null}::jsonb,
        void_reason = ${voidReason},
        returned_at = CASE WHEN ${outcome} = 'RESOLVED' THEN NOW() ELSE returned_at END,
        closed_at = NOW(),
        last_updated_at = NOW(),
        updated_at = NOW()
      WHERE id = ${input.entity_id}
      RETURNING *
    `;
    const closed = normalizeEntityDates(rows[0] as InjuryEntity);

    if (refusedReturnDate) {
      // Durable and greppable, because silence is what made the injury_date
      // version of this bug expensive to find: the write simply had not saved,
      // with no log line and no audit row.
      console.warn(
        `[Thread] ${input.entity_id} — kept the MD's actual_return_date ` +
          `${entity.actual_return_date ? toIsoDate(entity.actual_return_date) : "(none)"} over a system write of ` +
          `${toIsoDate(input.actual_return_date!)}. A hand-set return date is not re-derived.`,
      );
      // Best-effort: the GUARD is the guarantee, the record of it is not.
      try {
        await this.auditAppend({
          actor: "system",
          entity_type: "injury_thread",
          entity_id: input.entity_id,
          action: "md_return_write_refused",
          before: { actual_return_date: entity.actual_return_date ?? null },
          after: { actual_return_date: entity.actual_return_date ?? null },
          payload: {
            kept_actual_return_date: entity.actual_return_date
              ? toIsoDate(entity.actual_return_date)
              : null,
            refused_actual_return_date: toIsoDate(input.actual_return_date!),
            reason: "stored return_source is md; caller is system",
          },
        });
      } catch (err) {
        console.warn(
          `[Thread] ${input.entity_id} — could not record md_return_write_refused: ${String(err)}`,
        );
      }
    }

    await this.auditAppend({
      actor: input.closed_by && input.closed_by !== "system" ? "md" : "system",
      actor_id: input.closed_by ?? undefined,
      entity_type: "injury_thread",
      entity_id: input.entity_id,
      // A retraction is a different editorial act from a close and readers of
      // the audit trail should not have to parse the payload to tell them apart.
      action: isVoid ? "thread_voided" : "thread_closed",
      before: entity,
      after: closed,
      payload: isVoid
        ? { outcome, void_reason: voidReason }
        : {
            outcome,
            actual_return_date: actualIso,
            return_source: returnSourceIn ?? entity.return_source ?? null,
            accuracy_record: accuracy,
          },
    });

    return closed;
  }

  /**
   * Correct the stored laterality on an injury thread.
   *
   * The three clinical attributes on injury_entities — laterality, body_part,
   * injury_type — were written at INSERT and by nothing else, so a wrong side
   * was uncorrectable through any tool. That is not a cosmetic gap: the entity's
   * laterality is read back into every follow-up's prompt as thread context, and
   * it is half of the (player_id, body_part, laterality) dedup key, so a wrong
   * side both propagates into published prose and makes every correct later
   * report look like a laterality_thread_mismatch for the whole 21-day window.
   *
   * Scoped to laterality on purpose. body_part and injury_type key entity
   * matching in a way a correction cannot repair in place — changing them
   * retroactively re-points which reports should have matched this thread — and
   * that is a different, larger decision than "the side is wrong".
   *
   * Deliberately does NOT touch last_updated_at. That column drives
   * web_find_matching_entity's recency window, and a correction is bookkeeping,
   * not new injury activity: bumping it would silently extend the window in
   * which this thread absorbs new reports.
   */
  async correctThreadLaterality(input: {
    entity_id: string;
    laterality: Laterality;
    corrected_by: string;
    actor?: "md" | "automation";
    reason: string;
  }): Promise<{ entity: InjuryEntity; changed: boolean; previous_laterality: Laterality }> {
    const entity = await this.getEntity(input.entity_id);
    if (!entity) {
      throw new McpToolError(
        `Injury thread ${input.entity_id} not found`,
        "Verify the entity_id. web_list_threads or web_get_entity_for_post will give you a valid one.",
      );
    }
    if (entity.status === "VOID") {
      throw new McpToolError(
        `Injury thread ${input.entity_id} is VOID`,
        "A voided thread was retracted as never having described a real injury, so there is no side to correct. Leave it alone.",
      );
    }

    const previous = entity.laterality;
    // Idempotent: re-running a correction script must not manufacture a second
    // audit row claiming a change that did not happen.
    if (previous === input.laterality) {
      return { entity, changed: false, previous_laterality: previous };
    }

    const rows = await this.sql`
      UPDATE injury_entities SET
        laterality = ${input.laterality},
        updated_at = NOW()
      WHERE id = ${input.entity_id}
      RETURNING *
    `;
    const corrected = normalizeEntityDates(rows[0] as InjuryEntity);

    await this.auditAppend({
      actor: input.actor ?? "md",
      actor_id: input.corrected_by,
      entity_type: "injury_thread",
      entity_id: input.entity_id,
      action: "thread_laterality_corrected",
      before: entity,
      after: corrected,
      // before/after are stored only as hashes, so the readable diff has to live
      // here — same rule as otm_projection_reanchored.
      payload: {
        previous_laterality: previous,
        new_laterality: input.laterality,
        reason: input.reason,
        corrected_by: input.corrected_by,
        body_part: entity.body_part,
        player_id: entity.player_id,
      },
    });

    return { entity: corrected, changed: true, previous_laterality: previous };
  }

  /**
   * Reopen a closed thread — the undo for a wrong close.
   *
   * Until this shipped, `status` could never go back to 'ACTIVE' through any
   * tool in any of the three repos. That was survivable while only a person
   * ever closed a thread, because a person closes one thread at a time and
   * knows they did it. A return detector on a timer changes the shape of the
   * mistake: it can close the wrong thread, on its own, at three in the
   * morning, and the only repair was hand-written SQL against production with
   * no audit row. A machine must not be able to write something a human cannot
   * take back.
   *
   * Clears everything the close wrote — actual_return_date, return_source,
   * returned_at, closed_at, accuracy_record — because a half-reopened thread is
   * worse than either state: it would sit ACTIVE while an accuracy view still
   * scored its stale record.
   *
   * VOID is deliberately NOT reopenable. A retraction says the thread never
   * described a real injury; if the athlete really was hurt, the next report
   * opens a fresh thread through the normal path, which is both cheaper and
   * more honest than resurrecting a row we already said was wrong.
   *
   * Deliberately does NOT touch last_updated_at — same argument as
   * correctThreadLaterality. That column drives web_find_matching_entity's
   * 21-day window, and reopening is a correction of our own bookkeeping, not
   * new injury activity. A thread reopened outside the window should not start
   * absorbing reports again just because we fixed a mistake.
   */
  async reopenThread(input: {
    entity_id: string;
    reopened_by: string;
    reason: string;
  }): Promise<{ entity: InjuryEntity; previous_status: EntityStatus }> {
    const entity = await this.getEntity(input.entity_id);
    if (!entity) {
      throw new McpToolError(
        `Injury thread ${input.entity_id} not found`,
        "Verify the entity_id. web_list_threads will give you a valid one.",
      );
    }
    if (entity.status === "ACTIVE") {
      throw new McpToolError(
        `Injury thread ${input.entity_id} is already ACTIVE`,
        "Nothing to reopen.",
      );
    }
    if (entity.status === "VOID") {
      throw new McpToolError(
        `Injury thread ${input.entity_id} is VOID and cannot be reopened`,
        "A retracted thread stays retracted. If the athlete really was injured, let the next report open a fresh thread.",
      );
    }

    const previous = entity.status;
    const rows = await this.sql`
      UPDATE injury_entities SET
        status = 'ACTIVE',
        actual_return_date = NULL,
        return_source = NULL,
        accuracy_record = NULL,
        returned_at = NULL,
        closed_at = NULL,
        updated_at = NOW()
      WHERE id = ${input.entity_id}
      RETURNING *
    `;
    const reopened = normalizeEntityDates(rows[0] as InjuryEntity);

    await this.auditAppend({
      actor: input.reopened_by === "system" ? "system" : "md",
      actor_id: input.reopened_by,
      entity_type: "injury_thread",
      entity_id: input.entity_id,
      action: "thread_reopened",
      before: entity,
      after: reopened,
      // before/after are stored only as hashes, so the readable diff — the
      // thing someone auditing a wrong close actually needs — lives here.
      payload: {
        previous_status: previous,
        cleared_actual_return_date: entity.actual_return_date ?? null,
        cleared_return_source: entity.return_source ?? null,
        cleared_accuracy_record: entity.accuracy_record ?? null,
        reason: input.reason,
        reopened_by: input.reopened_by,
      },
    });

    return { entity: reopened, previous_status: previous };
  }

  async getThread(
    entityId: string,
  ): Promise<{ entity: InjuryEntity; updates: InjuryUpdate[] } | null> {
    const entity = await this.getEntity(entityId);
    if (!entity) return null;
    const updates = await this.listInjuryUpdates(entityId);
    return { entity, updates };
  }

  // Paged, and the page is only half the answer: `total` is what lets a caller
  // tell "that is every thread" from "that is the first hundred". Without it
  // the list truncated silently at the default limit and every consumer —
  // the accuracy view above all — computed over whatever happened to fit.
  //
  // `e.id` breaks last_updated_at ties. Offset paging over a non-unique sort
  // key may repeat or skip a row at each page boundary.
  async listThreads(input: {
    status?: EntityStatus;
    sport?: string;
    needs_date_review?: boolean;
    return_candidates?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<{ threads: ThreadListItem[]; total: number }> {
    const status = input.status ?? null;
    // Sport lives on players, not entities, and the join is already here. It
    // was projected but not filterable, so a caller scoped to one sport — the
    // return detector is NFL/NBA only — had to page the whole ACTIVE corpus
    // and throw most of it away.
    const sport = input.sport ?? null;
    const needsReview = input.needs_date_review ?? null;
    // Threads the return detector found a game for and declined to close. Read
    // from audit_log, not needs_date_review, because the md_manual guard can drop
    // that flag while the audit row is still written. A hold only counts against
    // the date it was made on: once the MD corrects the date it no longer speaks
    // for the thread, and the detector's next pass decides afresh. Only ACTIVE
    // threads qualify, since a closed one has nothing left to confirm.
    const returnCandidates = input.return_candidates === true;
    const limit = input.limit ?? 100;
    const offset = input.offset ?? 0;
    const countRows = await this.sql`
      SELECT COUNT(*)::int AS total
      FROM injury_entities e
      JOIN players p ON p.id = e.player_id
      WHERE (${status}::text IS NULL OR e.status = ${status})
        AND (${sport}::text IS NULL OR p.sport = ${sport})
        AND (${needsReview}::boolean IS NULL OR e.needs_date_review = ${needsReview})
        AND (
          NOT ${returnCandidates}::boolean
          OR (
            e.status = 'ACTIVE'
            AND LEFT(
              (SELECT a.payload->>'injury_date'
               FROM audit_log a
               WHERE a.entity_type = 'injury_thread'
                 AND a.entity_id = e.id
                 AND a.action IN ('return_before_first_report', 'return_before_credible_window')
               ORDER BY a.ts DESC
               LIMIT 1),
              10
            ) = to_char(e.injury_date, 'YYYY-MM-DD')
          )
        )
    `;
    const rows = await this.sql`
      SELECT e.id, e.player_id, e.body_part, e.laterality, e.injury_type, e.status,
             e.injury_date, e.injury_date_confidence, e.surgery_date, e.surgery_confirmed,
             e.needs_date_review, e.otm_projection, e.accuracy_record,
             e.date_resolution_sources, e.canonical_post_id,
             e.actual_return_date, e.returned_at, e.closed_at, e.void_reason,
             e.return_source,
             e.first_reported_at, e.last_updated_at,
             p.full_name AS athlete_name, p.sport AS sport,
             p.espn_athlete_id AS espn_athlete_id,
             t.display_name AS team_name,
             pw.published_windows,
             rh.return_hold
      FROM injury_entities e
      JOIN players p ON p.id = e.player_id
      LEFT JOIN teams t ON t.id = p.current_team_id
      -- Same rows listPublishedWindows returns for one thread. The estimate
      -- predicate is applied in TypeScript (pickScoredWindow), never here.
      LEFT JOIN LATERAL (
        SELECT json_agg(
                 json_build_object(
                   'id', ip.id,
                   'status', ip.status,
                   'return_to_play_min_weeks', ip.return_to_play_min_weeks,
                   'return_to_play_max_weeks', ip.return_to_play_max_weeks,
                   'rtp_confidence', ip.rtp_confidence,
                   'created_at', ip.created_at
                 )
                 ORDER BY ip.created_at, ip.id
               ) AS published_windows
        FROM injury_posts ip
        WHERE ip.status = 'PUBLISHED'
          AND (
            ip.id = e.canonical_post_id
            OR ip.id IN (SELECT u.post_id FROM injury_updates u
                         WHERE u.entity_id = e.id AND u.post_id IS NOT NULL)
          )
      ) pw ON TRUE
      -- Reads no audit row unless asked, so the other callers pay nothing.
      LEFT JOIN LATERAL (
        SELECT json_build_object(
                 'action', a.action,
                 'candidate_return_date', a.payload->>'candidate_return_date',
                 'game_url', a.payload->>'game_url',
                 'first_report_date', a.payload->>'first_report_date',
                 'earliest_credible_return', a.payload->>'earliest_credible_return',
                 'injury_date', a.payload->>'injury_date',
                 'at', a.ts
               ) AS return_hold
        FROM audit_log a
        WHERE ${returnCandidates}::boolean
          AND a.entity_type = 'injury_thread'
          AND a.entity_id = e.id
          AND a.action IN ('return_before_first_report', 'return_before_credible_window')
        ORDER BY a.ts DESC
        LIMIT 1
      ) rh ON TRUE
      WHERE (${status}::text IS NULL OR e.status = ${status})
        AND (${sport}::text IS NULL OR p.sport = ${sport})
        AND (${needsReview}::boolean IS NULL OR e.needs_date_review = ${needsReview})
        AND (
          NOT ${returnCandidates}::boolean
          OR (
            e.status = 'ACTIVE'
            AND LEFT(rh.return_hold->>'injury_date', 10) = to_char(e.injury_date, 'YYYY-MM-DD')
          )
        )
      ORDER BY e.last_updated_at DESC, e.id DESC
      LIMIT ${limit}
      OFFSET ${offset}
    `;
    const total = Number((countRows as Array<{ total?: unknown }>)[0]?.total ?? 0);
    return {
      threads: (rows as Array<ThreadListItem & { published_windows?: PublishedWindowRow[] | null }>).map(
        ({ published_windows, ...row }) =>
          normalizeThreadListItem({
            ...row,
            scored_window: pickScoredWindow(published_windows ?? []),
          } as ThreadListItem),
      ),
      total: Number.isFinite(total) ? total : 0,
    };
  }

  // ── Audit log ────────────────────────────────────────────────────────
  async auditAppend(input: AuditAppendInput): Promise<AuditEntry> {
    const beforeHash = input.before !== undefined ? hashPayload(input.before) : null;
    const afterHash = input.after !== undefined ? hashPayload(input.after) : null;
    const payload = input.payload ?? null;

    const rows = await this.sql`
      INSERT INTO audit_log (
        actor, actor_id, entity_type, entity_id, action,
        before_hash, after_hash, payload
      ) VALUES (
        ${input.actor}, ${input.actor_id ?? null},
        ${input.entity_type}, ${input.entity_id ?? null}, ${input.action},
        ${beforeHash}, ${afterHash},
        ${payload ? JSON.stringify(payload) : null}
      )
      RETURNING *
    `;
    return rows[0] as AuditEntry;
  }

  async listAuditEntries(
    entityType: string,
    entityId: string,
    limit = 100,
  ): Promise<AuditEntry[]> {
    const rows = await this.sql`
      SELECT * FROM audit_log
      WHERE entity_type = ${entityType} AND entity_id = ${entityId}
      ORDER BY ts DESC
      LIMIT ${limit}
    `;
    return rows as AuditEntry[];
  }

  // ── Desk candidates (Phase 1 promotion path) ──────────────────────────
  // Upsert the OPEN proposal for an entity. If a PROPOSED candidate already
  // exists (uniq_open_candidate_per_entity), refresh its score/reasons/source
  // in place instead of inserting a duplicate. Decided rows are untouched.
  async proposeCandidate(input: ProposeCandidateInput): Promise<DeskCandidate> {
    const kind = input.candidate_kind ?? "NEW_POST";
    if (kind === "RETURN_WATCH_UPDATE" && !input.target_desk_post_id) {
      throw new McpToolError(
        "target_desk_post_id is required for candidate_kind RETURN_WATCH_UPDATE",
        "Look up the entity's PUBLISHED desk_post (web_get_published_desk_post_for_entity) and pass its id.",
      );
    }
    if (kind === "NEW_POST" && input.target_desk_post_id) {
      throw new McpToolError(
        "target_desk_post_id must be omitted for candidate_kind NEW_POST",
        "Only RETURN_WATCH_UPDATE candidates target an existing desk_post.",
      );
    }
    const reasons = input.reasons !== undefined ? JSON.stringify(input.reasons) : null;
    const rows = await this.sql`
      INSERT INTO desk_candidates (
        entity_id, source_post_id, promotion_score, reasons, status,
        candidate_kind, target_desk_post_id
      ) VALUES (
        ${input.entity_id}, ${input.source_post_id ?? null},
        ${input.promotion_score}, ${reasons}, 'PROPOSED',
        ${kind}, ${input.target_desk_post_id ?? null}
      )
      ON CONFLICT (entity_id) WHERE status = 'PROPOSED'
      DO UPDATE SET
        source_post_id = EXCLUDED.source_post_id,
        promotion_score = EXCLUDED.promotion_score,
        reasons = EXCLUDED.reasons,
        candidate_kind = EXCLUDED.candidate_kind,
        target_desk_post_id = EXCLUDED.target_desk_post_id,
        proposed_at = NOW(),
        updated_at = NOW()
      RETURNING *
    `;
    const candidate = rows[0] as DeskCandidate;
    await this.auditAppend({
      actor: input.proposed_by && input.proposed_by !== "system" ? "md" : "system",
      actor_id: input.proposed_by ?? "promotion-scorer",
      entity_type: "desk_candidate",
      entity_id: candidate.id,
      action: "propose_candidate",
      payload: {
        injury_entity_id: input.entity_id,
        source_post_id: input.source_post_id ?? null,
        promotion_score: input.promotion_score,
        reasons: input.reasons ?? null,
        candidate_kind: kind,
        target_desk_post_id: input.target_desk_post_id ?? null,
      },
    });
    return candidate;
  }

  async listCandidates(status?: CandidateStatus, limit = 100): Promise<CandidateListItem[]> {
    const base = `
      SELECT
        c.*,
        p.full_name      AS athlete_name,
        e.injury_type    AS injury_type,
        e.body_part      AS body_part,
        e.laterality     AS laterality,
        pl.sport         AS sport,
        pl.headline      AS headline,
        pl.slug          AS slug
      FROM desk_candidates c
      JOIN injury_entities e ON e.id = c.entity_id
      LEFT JOIN players p     ON p.id = e.player_id
      LEFT JOIN injury_posts pl ON pl.id = c.source_post_id
    `;
    const rows = status
      ? await this.sql(
          `${base} WHERE c.status = $1 ORDER BY c.promotion_score DESC, c.proposed_at DESC LIMIT $2`,
          [status, limit],
        )
      : await this.sql(
          `${base} ORDER BY c.promotion_score DESC, c.proposed_at DESC LIMIT $1`,
          [limit],
        );
    return rows as CandidateListItem[];
  }

  // MD triage. PROPOSED → ACCEPTED | DISMISSED. (PROMOTED is set in Phase 2
  // when an accepted candidate actually produces a desk_post.)
  async decideCandidate(
    candidateId: string,
    decision: "ACCEPTED" | "DISMISSED",
    decidedBy: string,
  ): Promise<DeskCandidate> {
    const rows = await this.sql`
      UPDATE desk_candidates
      SET status = ${decision}, decided_at = NOW(), decided_by = ${decidedBy}, updated_at = NOW()
      WHERE id = ${candidateId} AND status = 'PROPOSED'
      RETURNING *
    `;
    if (rows.length === 0) {
      throw new McpToolError(
        `Candidate ${candidateId} not found or already decided`,
        "Only PROPOSED candidates can be decided. Use web_list_candidates to find open candidates.",
      );
    }
    const candidate = rows[0] as DeskCandidate;
    await this.auditAppend({
      actor: "md",
      actor_id: decidedBy,
      entity_type: "desk_candidate",
      entity_id: candidate.id,
      action: decision === "ACCEPTED" ? "accept_candidate" : "dismiss_candidate",
      payload: { injury_entity_id: candidate.entity_id, decision },
    });
    return candidate;
  }

  async updateMdReview(input: UpdateMdReviewInput): Promise<MdReview & { post_updated: boolean }> {
    const rows = await this.sql(
      `UPDATE md_reviews
       SET status = $1, reviewer_notes = $2, reviewed_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [input.status, input.reviewer_notes ?? null, input.id],
    );

    if (rows.length === 0) {
      throw new McpToolError(
        `MD review ${input.id} not found`,
        "Verify the review id is correct. Use web_list_md_reviews to find valid review IDs.",
      );
    }

    const review = rows[0] as MdReview;
    let post_updated = false;

    if (input.status === "APPROVED") {
      await this.sql`
        UPDATE injury_posts
        SET status = 'PUBLISHED', updated_at = NOW()
        WHERE id = ${review.post_id}
      `;
      post_updated = true;
    }

    return { ...review, post_updated };
  }

  // ── Auth / identity (Phase 2 foundation) ──────────────────────────────
  // getUser is the role re-derive primitive: the future desk_publish gate looks
  // up the reviewer's id here and trusts the DB's role, not the caller's claim.
  async getUser(id: string): Promise<User | null> {
    const rows = await this.sql`
      SELECT id, email, role, name, created_at
      FROM users
      WHERE id = ${id}
    `;
    return rows.length > 0 ? (rows[0] as User) : null;
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const rows = await this.sql`
      SELECT id, email, role, name, created_at
      FROM users
      WHERE email_lower = ${email.toLowerCase()}
    `;
    return rows.length > 0 ? (rows[0] as User) : null;
  }

  // Idempotent on email (case-insensitive). Used to seed/maintain identities;
  // the NextAuth adapter does NOT mint users from the client (single-MD model),
  // but this exists for explicit administrative provisioning. Audited.
  async upsertUser(input: UpsertUserInput): Promise<User> {
    const rows = await this.sql`
      INSERT INTO users (email, role, name)
      VALUES (${input.email}, ${input.role}, ${input.name ?? null})
      ON CONFLICT (email) DO UPDATE SET
        role = EXCLUDED.role,
        name = COALESCE(EXCLUDED.name, users.name)
      RETURNING id, email, role, name, created_at
    `;
    const user = rows[0] as User;
    await this.auditAppend({
      actor: "system",
      actor_id: "auth-provisioning",
      entity_type: "user",
      entity_id: user.id,
      action: "upsert_user",
      payload: { email: user.email, role: user.role },
    });
    return user;
  }

  async createVerificationToken(
    input: CreateVerificationTokenInput,
  ): Promise<VerificationToken> {
    const rows = await this.sql`
      INSERT INTO verification_token (identifier, token, expires)
      VALUES (${input.identifier}, ${input.token}, ${input.expires})
      RETURNING identifier, token, expires
    `;
    return rows[0] as VerificationToken;
  }

  // Atomic delete-on-read: a magic-link token is single-use, so consuming it is
  // a DELETE ... RETURNING. Returns null if the token was already used or never
  // existed. NEVER split into select-then-delete (replay window).
  async useVerificationToken(
    identifier: string,
    token: string,
  ): Promise<VerificationToken | null> {
    const rows = await this.sql`
      DELETE FROM verification_token
      WHERE identifier = ${identifier} AND token = ${token}
      RETURNING identifier, token, expires
    `;
    return rows.length > 0 ? (rows[0] as VerificationToken) : null;
  }

  // ── Desk posts (Phase 2C) ─────────────────────────────────────────────
  // content_hash is deskContentHash(title, sections, meta, body) EVERYWHERE
  // (create/update/attest/publish) so the gate's equality check is meaningful.
  // Route every hash through that one helper — hashing the body alone would
  // leave `meta` (faqs, conflict_flag, …) editable after attestation, which
  // silently defeats the gate. See desk-sections.ts for the legacy fallback.
  private deskSlugify(title: string): string {
    return slugify(title, 200, "injury-desk-post");
  }

  private resolveUniqueDeskSlug(baseSlug: string): Promise<string> {
    return this.resolveUniqueSlugWith(
      baseSlug,
      async (slug) => (await this.sql`SELECT id FROM desk_posts WHERE slug = ${slug}`).length > 0,
    );
  }

  // Create a DRAFT desk_post from an ACCEPTED candidate. Writes the v1 version
  // row and flips the candidate ACCEPTED → PROMOTED (its terminal state).
  async createDraft(input: CreateDraftInput): Promise<DeskPost> {
    const candRows = await this.sql`
      SELECT id, entity_id, status FROM desk_candidates WHERE id = ${input.candidate_id}
    `;
    if (candRows.length === 0) {
      throw new McpToolError(
        `Candidate ${input.candidate_id} not found`,
        "Use web_list_candidates to find a valid candidate id.",
      );
    }
    const candidate = candRows[0] as { id: string; entity_id: string; status: string };
    if (candidate.status !== "ACCEPTED") {
      throw new McpToolError(
        `Candidate ${input.candidate_id} is ${candidate.status}, not ACCEPTED`,
        "Only an ACCEPTED candidate can be drafted into a desk post. Accept it first via web_decide_candidate.",
      );
    }

    const slug = await this.resolveUniqueDeskSlug(this.deskSlugify(input.title));
    const sections = normalizeSections(input.sections);
    const meta = normalizeMeta(input.meta);
    const markdownBody = serializeSections(sections, meta);
    const contentHash = deskContentHash(input.title, sections, meta, markdownBody);
    const draftJson = input.draft_json !== undefined ? JSON.stringify(input.draft_json) : null;
    const sourceAttribution =
      input.source_attribution !== undefined ? JSON.stringify(input.source_attribution) : null;
    const sectionsJson = JSON.stringify(sections);
    const metaJson = JSON.stringify(meta);

    const postRows = await this.sql`
      INSERT INTO desk_posts (
        candidate_id, entity_id, slug, title, markdown_body, sections, meta, draft_json,
        status, version, author_id, content_hash, source_attribution, disclaimer_present
      ) VALUES (
        ${input.candidate_id}, ${candidate.entity_id}, ${slug}, ${input.title},
        ${markdownBody}, ${sectionsJson}, ${metaJson}, ${draftJson}, 'DRAFT', 1, ${input.author_id},
        ${contentHash}, ${sourceAttribution}, ${input.disclaimer_present ?? false}
      )
      RETURNING *
    `;
    const post = postRows[0] as DeskPost;

    await this.sql`
      INSERT INTO desk_post_versions (
        desk_post_id, version, markdown_body, sections, meta, draft_json, content_hash, edited_by, edit_diff
      ) VALUES (
        ${post.id}, 1, ${markdownBody}, ${sectionsJson}, ${metaJson}, ${draftJson}, ${contentHash},
        ${input.author_id}, ${null}
      )
    `;

    await this.sql`
      UPDATE desk_candidates
      SET status = 'PROMOTED', decided_at = NOW(), updated_at = NOW()
      WHERE id = ${input.candidate_id} AND status = 'ACCEPTED'
    `;

    await this.auditAppend({
      actor: "md",
      actor_id: input.author_id,
      entity_type: "desk_post",
      entity_id: post.id,
      action: "create_draft",
      payload: { candidate_id: input.candidate_id, entity_id: candidate.entity_id, slug },
    });
    return post;
  }

  // Edit a DRAFT or READY post. Writes a new version row on every save. Editing a
  // READY post reverts it to DRAFT — the prior attestation is now stale, and the
  // UI should reflect that (the publish gate's hash compare catches it regardless).
  async updateDraft(input: UpdateDraftInput): Promise<DeskPost> {
    const current = await this.sql`SELECT * FROM desk_posts WHERE id = ${input.desk_post_id}`;
    if (current.length === 0) {
      throw new McpToolError(
        `Desk post ${input.desk_post_id} not found`,
        "Use desk_list to find a valid desk post id.",
      );
    }
    const prev = current[0] as DeskPost;
    if (prev.status !== "DRAFT" && prev.status !== "READY") {
      throw new McpToolError(
        `Desk post ${input.desk_post_id} is ${prev.status} and cannot be edited`,
        "Only DRAFT or READY posts can be edited.",
      );
    }

    const newVersion = prev.version + 1;
    // Merge partial section edits onto what is stored — the editor autosaves the
    // section the MD is typing in, not all seven. A legacy row (sections NULL,
    // migration 016) normalizes to seven empty strings, so the first save after
    // the migration starts a real section set rather than throwing.
    const sections = normalizeSections({
      ...normalizeSections(prev.sections),
      ...(input.sections ?? {}),
    });
    const meta = input.meta !== undefined ? normalizeMeta(input.meta) : normalizeMeta(prev.meta);
    const title = input.title ?? prev.title;
    const markdownBody = serializeSections(sections, meta);
    const contentHash = deskContentHash(title, sections, meta, markdownBody);
    const newStatus: DeskPostStatus = prev.status === "READY" ? "DRAFT" : prev.status;
    const draftJson = input.draft_json !== undefined ? JSON.stringify(input.draft_json) : null;
    const sourceAttribution =
      input.source_attribution !== undefined ? JSON.stringify(input.source_attribution) : null;
    const editDiff = input.edit_diff !== undefined ? JSON.stringify(input.edit_diff) : null;
    const sectionsJson = JSON.stringify(sections);
    const metaJson = JSON.stringify(meta);

    const updated = await this.sql`
      UPDATE desk_posts SET
        title = ${title},
        markdown_body = ${markdownBody},
        sections = ${sectionsJson},
        meta = ${metaJson},
        draft_json = COALESCE(${draftJson}, draft_json),
        source_attribution = COALESCE(${sourceAttribution}, source_attribution),
        disclaimer_present = COALESCE(${input.disclaimer_present ?? null}, disclaimer_present),
        content_hash = ${contentHash},
        version = ${newVersion},
        status = ${newStatus},
        updated_at = NOW()
      WHERE id = ${input.desk_post_id} AND status = ${prev.status} AND version = ${prev.version}
      RETURNING *
    `;
    // Optimistic lock: if the row moved (e.g. a concurrent publish/edit) between
    // the read above and this write, the guarded UPDATE matches nothing rather
    // than silently mutating a now-PUBLISHED post back to DRAFT.
    if (updated.length === 0) {
      throw new McpToolError(
        `Desk post ${input.desk_post_id} changed concurrently`,
        "The post was modified since it was read. Re-fetch it with desk_get and retry the edit.",
      );
    }
    const post = updated[0] as DeskPost;

    await this.sql`
      INSERT INTO desk_post_versions (
        desk_post_id, version, markdown_body, sections, meta, draft_json, content_hash, edited_by, edit_diff
      ) VALUES (
        ${post.id}, ${newVersion}, ${markdownBody}, ${sectionsJson}, ${metaJson}, ${draftJson},
        ${contentHash}, ${input.edited_by}, ${editDiff}
      )
    `;

    await this.auditAppend({
      actor: "md",
      actor_id: input.edited_by,
      entity_type: "desk_post",
      entity_id: post.id,
      action: "update_draft",
      before: prev.markdown_body,
      after: markdownBody,
      payload: { version: newVersion, reverted_to_draft: newStatus !== prev.status },
    });
    return post;
  }

  // Read-only lint of the current stored body + sections. Backs desk_lint.
  async lintDeskPostById(deskPostId: string): ReturnType<typeof lintDeskPost> {
    const rows = await this.sql`SELECT * FROM desk_posts WHERE id = ${deskPostId}`;
    if (rows.length === 0) {
      throw new McpToolError(
        `Desk post ${deskPostId} not found`,
        "Use desk_list to find a valid desk post id.",
      );
    }
    const post = rows[0] as DeskPost;
    return await lintDeskPost({
      title: post.title,
      markdown_body: post.markdown_body,
      sections: post.sections,
      meta: post.meta,
      draft_json: post.draft_json,
      source_attribution: post.source_attribution,
      disclaimer_present: post.disclaimer_present,
    });
  }

  // Physician attestation. Re-derives role from the DB (never trusts the caller)
  // and refuses unless role === 'md' AND all three review confirmations are true.
  // Snapshots content_hash of the CURRENT body, records the attestation, points
  // the post at it, and moves the post to READY.
  async attestDeskPost(input: AttestInput): Promise<DeskAttestation> {
    const user = await this.getUser(input.reviewer_user_id);

    const postRows = await this.sql`SELECT * FROM desk_posts WHERE id = ${input.desk_post_id}`;
    if (postRows.length === 0) {
      throw new McpToolError(
        `Desk post ${input.desk_post_id} not found`,
        "Use desk_list to find a valid desk post id.",
      );
    }
    const post = postRows[0] as DeskPost;
    // Role (re-derived from DB), the three confirmations, and attestable status.
    assertCanAttest(user, input, post);

    // Must match evaluatePublishGate's recomputation exactly, or the gate can
    // never pass. Both go through deskContentHash.
    const contentHash = deskContentHash(post.title, post.sections, post.meta, post.markdown_body);
    const attRows = await this.sql`
      INSERT INTO desk_attestations (
        desk_post_id, reviewer_user_id, reviewed_source_reports,
        edited_for_accuracy, framing_confirmed, content_hash, ip
      ) VALUES (
        ${input.desk_post_id}, ${input.reviewer_user_id}, ${input.reviewed_source_reports},
        ${input.edited_for_accuracy}, ${input.framing_confirmed}, ${contentHash}, ${input.ip ?? null}
      )
      RETURNING *
    `;
    const attestation = attRows[0] as DeskAttestation;

    // Status-guarded so a publish/retract landing between the read above and
    // this write can't demote a live post back to READY with a fresh attestation.
    const moved = await this.sql`
      UPDATE desk_posts
      SET attestation_id = ${attestation.id}, reviewed_by = ${input.reviewer_user_id},
          status = 'READY', updated_at = NOW()
      WHERE id = ${input.desk_post_id} AND status IN ('DRAFT', 'READY')
      RETURNING id
    `;
    if (moved.length === 0) {
      throw new McpToolError(
        `Desk post ${input.desk_post_id} changed status during attestation`,
        "The post left DRAFT/READY since it was read. Re-fetch it with desk_get and retry.",
      );
    }

    await this.auditAppend({
      actor: "md",
      actor_id: input.reviewer_user_id,
      entity_type: "desk_post",
      entity_id: post.id,
      action: "attest",
      payload: { attestation_id: attestation.id, content_hash: contentHash },
    });
    return attestation;
  }

  // THE PUBLISH GATE — the medico-legal defensibility backbone. A blocked publish
  // is a SUCCESSFUL result with published:false (frontend maps to 422); only a
  // missing post or wrong status throws. Passes iff ALL hold:
  //   • DB-derived role of reviewer === 'md' (re-derived here, never trusted)
  //   • latest attestation's content_hash === hashPayload(current body)
  //   • linter returns zero blockers
  async publishDeskPost(deskPostId: string, reviewerUserId: string): Promise<PublishResult> {
    const postRows = await this.sql`SELECT * FROM desk_posts WHERE id = ${deskPostId}`;
    if (postRows.length === 0) {
      throw new McpToolError(
        `Desk post ${deskPostId} not found`,
        "Use desk_list to find a valid desk post id.",
      );
    }
    const post = postRows[0] as DeskPost;
    if (post.status !== "READY") {
      throw new McpToolError(
        `Desk post ${deskPostId} is ${post.status}, not READY`,
        "Attest the post (desk_attest) before publishing.",
      );
    }

    const user = await this.getUser(reviewerUserId);

    // Use the attestation the attest flow explicitly pointed the post at — the
    // deterministic source of truth — not a nondeterministic latest-by-timestamp.
    const attRows = post.attestation_id
      ? await this.sql`SELECT * FROM desk_attestations WHERE id = ${post.attestation_id}`
      : [];
    const latest = attRows.length > 0 ? (attRows[0] as DeskAttestation) : null;

    const { blockers } = await lintDeskPost({
      title: post.title,
      markdown_body: post.markdown_body,
      sections: post.sections,
      meta: post.meta,
      draft_json: post.draft_json,
      source_attribution: post.source_attribution,
      disclaimer_present: post.disclaimer_present,
    });

    const gate = evaluatePublishGate(post, user, latest, blockers);

    if (!gate.passed) {
      await this.auditAppend({
        actor: "md",
        actor_id: reviewerUserId,
        entity_type: "desk_post",
        entity_id: post.id,
        action: "publish_blocked",
        payload: {
          role_ok: gate.role_ok,
          hash_match: gate.hash_match,
          blocker_count: blockers.length,
          reasons: gate.reasons,
        },
      });
      return { published: false, gate, post: null };
    }

    const updated = await this.sql`
      UPDATE desk_posts
      SET status = 'PUBLISHED', published_at = NOW(), reviewed_by = ${reviewerUserId}, updated_at = NOW()
      WHERE id = ${deskPostId} AND status = 'READY'
      RETURNING *
    `;
    // If the row left READY between the gate check and this write, the guarded
    // UPDATE matches nothing. Report a blocked publish (with a concurrency
    // reason) rather than a false published:true / undefined post — the audit
    // trail must never record a publish that did not happen.
    if (updated.length === 0) {
      const concurrentReason = "post status changed during publish (concurrent modification)";
      const blockedGate: PublishGate = {
        ...gate,
        passed: false,
        reasons: [...gate.reasons, concurrentReason],
      };
      await this.auditAppend({
        actor: "md",
        actor_id: reviewerUserId,
        entity_type: "desk_post",
        entity_id: post.id,
        action: "publish_blocked",
        payload: { role_ok: gate.role_ok, hash_match: gate.hash_match, reasons: blockedGate.reasons },
      });
      return { published: false, gate: blockedGate, post: null };
    }
    const publishedPost = updated[0] as DeskPost;
    await this.refreshDraftJson(publishedPost);

    await this.auditAppend({
      actor: "md",
      actor_id: reviewerUserId,
      entity_type: "desk_post",
      entity_id: post.id,
      action: "publish",
      payload: {
        attestation_id: latest?.id ?? null,
        content_hash: deskContentHash(post.title, post.sections, post.meta, post.markdown_body),
        slug: post.slug,
      },
    });
    return { published: true, gate, post: publishedPost };
  }

  // Retract a PUBLISHED post. MD-only (role re-derived). Refreshes draft_json so
  // its _sideline.status flips to RETRACTED — that snapshot is what the frontend
  // serves as {slug}.retracted.json, which the kpjmd builder turns into a
  // tombstone page at the same URL.
  async retractDeskPost(deskPostId: string, reviewerUserId: string): Promise<DeskPost> {
    const user = await this.getUser(reviewerUserId);
    if (!user || user.role !== "md") {
      throw new McpToolError(
        `Reviewer ${reviewerUserId} is not an MD`,
        "Only an MD identity can retract a desk post.",
      );
    }
    const rows = await this.sql`
      UPDATE desk_posts
      SET status = 'RETRACTED', updated_at = NOW()
      WHERE id = ${deskPostId} AND status = 'PUBLISHED'
      RETURNING *
    `;
    if (rows.length === 0) {
      throw new McpToolError(
        `Desk post ${deskPostId} not found or not PUBLISHED`,
        "Only a PUBLISHED post can be retracted.",
      );
    }
    const post = rows[0] as DeskPost;
    // Without this the retracted post's draft_json keeps reporting PUBLISHED
    // forever: appends are the only other refresh trigger, and they require
    // PUBLISHED status, so a retracted post can never refresh on its own.
    await this.refreshDraftJson(post);
    await this.auditAppend({
      actor: "md",
      actor_id: reviewerUserId,
      entity_type: "desk_post",
      entity_id: post.id,
      action: "retract",
      payload: { slug: post.slug },
    });
    return post;
  }

  // Correct the title of a PUBLISHED desk post — the one edit allowed after
  // publish. desk_update_draft stays locked to DRAFT/READY on purpose: a general
  // post-publish edit would let any section change behind a published attestation.
  //
  // The title is inside deskContentHash, so a correction MOVES content_hash, and
  // the attestation the post was published under no longer covers what it says.
  // This call therefore RE-ATTESTS: same MD-only, three-confirmation guard as
  // desk_attest, a new desk_attestations row for the new hash, and attestation_id
  // re-pointed at it. Every hash a live page can carry stays covered by an MD.
  //
  // MD only. Unlike web_thread_correct_laterality there is no 'automation' actor:
  // this is published content under the physician credential.
  //
  // kpjmd_* is deliberately left alone. kpjmd_content_hash still holds the OLD
  // hash, so the desk shows the page as stale, and desk_confirm_kpjmd_live
  // reports "live page is stale" until the handoff is rebuilt and rsynced.
  async correctDeskPostTitle(input: CorrectTitleInput): Promise<CorrectTitleResult> {
    const user = await this.getUser(input.reviewer_user_id);
    assertMdConfirmations(user, input);

    const rows = await this.sql`SELECT * FROM desk_posts WHERE id = ${input.desk_post_id}`;
    if (rows.length === 0) {
      throw new McpToolError(
        `Desk post ${input.desk_post_id} not found`,
        "Use desk_list to find a valid desk post id.",
      );
    }
    const prev = rows[0] as DeskPost;
    if (prev.status !== "PUBLISHED") {
      throw new McpToolError(
        `Desk post ${input.desk_post_id} is ${prev.status}, not PUBLISHED`,
        prev.status === "RETRACTED"
          ? "A retracted post is a tombstone and has no headline to correct."
          : "Edit a DRAFT or READY post's title with desk_update_draft.",
      );
    }

    const title = input.title.trim();
    // Idempotent: re-submitting the stored title must not manufacture a second
    // attestation or an audit row claiming a change that did not happen.
    if (title === prev.title) {
      return {
        post: prev,
        changed: false,
        previous_title: prev.title,
        previous_content_hash: prev.content_hash,
        attestation: null,
      };
    }

    const titleFindings = checkTitle(title, prev.meta);
    if (titleFindings.length > 0) {
      throw new McpToolError(titleFindings[0].message, "Correct to a full headline.");
    }

    // markdown_body does not carry the title (serializeSections), so only the
    // hash moves.
    const contentHash = deskContentHash(title, prev.sections, prev.meta, prev.markdown_body);
    const newVersion = prev.version + 1;

    // Attestation first: if the post write below loses a race, this row is an
    // unreferenced orphan — harmless. The reverse order could leave a published
    // title pointing at an attestation that was never written.
    const attRows = await this.sql`
      INSERT INTO desk_attestations (
        desk_post_id, reviewer_user_id, reviewed_source_reports,
        edited_for_accuracy, framing_confirmed, content_hash, ip
      ) VALUES (
        ${prev.id}, ${input.reviewer_user_id}, ${input.reviewed_source_reports},
        ${input.edited_for_accuracy}, ${input.framing_confirmed}, ${contentHash}, ${input.ip ?? null}
      )
      RETURNING *
    `;
    const attestation = attRows[0] as DeskAttestation;

    const updated = await this.sql`
      UPDATE desk_posts SET
        title = ${title},
        content_hash = ${contentHash},
        attestation_id = ${attestation.id},
        reviewed_by = ${input.reviewer_user_id},
        version = ${newVersion},
        updated_at = NOW()
      WHERE id = ${prev.id} AND status = 'PUBLISHED' AND version = ${prev.version}
      RETURNING *
    `;
    if (updated.length === 0) {
      throw new McpToolError(
        `Desk post ${input.desk_post_id} changed concurrently`,
        "The post was modified since it was read. Re-fetch it with desk_get and retry the correction.",
      );
    }
    const post = updated[0] as DeskPost;

    await this.sql`
      INSERT INTO desk_post_versions (
        desk_post_id, version, markdown_body, sections, meta, draft_json, content_hash, edited_by, edit_diff
      ) VALUES (
        ${post.id}, ${newVersion}, ${post.markdown_body}, ${JSON.stringify(post.sections)},
        ${JSON.stringify(post.meta)}, ${null}, ${contentHash}, ${input.reviewer_user_id},
        ${JSON.stringify({ title: { from: prev.title, to: title } })}
      )
    `;

    // The handoff's headline and _sideline.content_hash both come from this row.
    await this.refreshDraftJson(post);

    await this.auditAppend({
      actor: "md",
      actor_id: input.reviewer_user_id,
      entity_type: "desk_post",
      entity_id: post.id,
      action: "desk_title_corrected",
      before: prev,
      after: post,
      // before/after are stored only as hashes, so the readable diff lives here.
      payload: {
        previous_title: prev.title,
        new_title: title,
        reason: input.reason,
        previous_content_hash: prev.content_hash,
        new_content_hash: contentHash,
        attestation_id: attestation.id,
        version: newVersion,
        slug: post.slug,
      },
    });

    const fresh = await this.sql`SELECT * FROM desk_posts WHERE id = ${post.id}`;
    return {
      post: (fresh[0] as DeskPost | undefined) ?? post,
      changed: true,
      previous_title: prev.title,
      previous_content_hash: prev.content_hash,
      attestation,
    };
  }

  // Correct the sections or prose meta of a PUBLISHED desk post. The same design
  // as correctDeskPostTitle — MD only, re-attests the new hash, version-guarded
  // UPDATE, a desk_post_versions row, an audit row with a readable diff, the
  // handoff refreshed, kpjmd_* left alone so the live page reads stale — plus two
  // guards a title never needed:
  //
  //   • A size cap (desk-correction.ts). A correction fixes a typo or a misstated
  //     fact; a rewrite behind a "correction" is a retraction and a new post.
  //   • The linter, on the corrected post. A section edit can introduce
  //     diagnosis_as_fact where a title edit cannot. Deterministic blockers always
  //     refuse; a classifier blocker refuses only when the published post, linted
  //     in the same call, did not already carry that code — the classifier is
  //     nondeterministic, and an untouched sentence must not block a typo fix.
  async correctDeskPostContent(input: CorrectContentInput): Promise<CorrectContentResult> {
    const user = await this.getUser(input.reviewer_user_id);
    assertMdConfirmations(user, input);

    const rows = await this.sql`SELECT * FROM desk_posts WHERE id = ${input.desk_post_id}`;
    if (rows.length === 0) {
      throw new McpToolError(
        `Desk post ${input.desk_post_id} not found`,
        "Use desk_list to find a valid desk post id.",
      );
    }
    const prev = rows[0] as DeskPost;
    if (prev.status !== "PUBLISHED") {
      throw new McpToolError(
        `Desk post ${input.desk_post_id} is ${prev.status}, not PUBLISHED`,
        prev.status === "RETRACTED"
          ? "A retracted post is a tombstone and has no content to correct."
          : "Edit a DRAFT or READY post with desk_update_draft.",
      );
    }

    let merged: MergedCorrection;
    try {
      merged = mergeCorrection(prev.sections, prev.meta, input.sections, input.meta);
    } catch (err) {
      throw new McpToolError((err as Error).message, "Retract and republish to restructure a post.");
    }
    const { sections, meta, diff, total_distance } = merged;

    // Idempotent: nothing differs from what is stored, so nothing is attested.
    if (Object.keys(diff).length === 0) {
      return {
        post: prev,
        changed: false,
        diff,
        previous_content_hash: prev.content_hash,
        attestation: null,
      };
    }

    const overCap = sizeCapViolations(diff, total_distance);
    if (overCap.length > 0) {
      throw new McpToolError(
        `Too large for a correction: ${overCap.join("; ")}`,
        "A correction fixes a typo or a misstated fact. For a larger change, retract the post and publish a new one.",
      );
    }

    const markdownBody = serializeSections(sections, meta);
    const lintBase = {
      title: prev.title,
      draft_json: prev.draft_json,
      source_attribution: prev.source_attribution,
      disclaimer_present: prev.disclaimer_present,
    };
    const [beforeLint, afterLint] = await Promise.all([
      lintDeskPost({ ...lintBase, markdown_body: prev.markdown_body, sections: prev.sections, meta: prev.meta }),
      lintDeskPost({ ...lintBase, markdown_body: markdownBody, sections, meta }),
    ]);
    const refusing = refusingBlockers(beforeLint.blockers, afterLint.blockers);
    if (refusing.length > 0) {
      throw new McpToolError(
        `The corrected post fails the linter: ${refusing.map((f) => `${f.code}: ${f.message}`).join(" | ")}`,
        "Reword the correction so it passes the same framing rules the post was published under.",
      );
    }

    const contentHash = deskContentHash(prev.title, sections, meta, markdownBody);
    const newVersion = prev.version + 1;
    const sectionsJson = JSON.stringify(sections);
    const metaJson = JSON.stringify(meta);

    // Attestation first, for the reason given in correctDeskPostTitle.
    const attRows = await this.sql`
      INSERT INTO desk_attestations (
        desk_post_id, reviewer_user_id, reviewed_source_reports,
        edited_for_accuracy, framing_confirmed, content_hash, ip
      ) VALUES (
        ${prev.id}, ${input.reviewer_user_id}, ${input.reviewed_source_reports},
        ${input.edited_for_accuracy}, ${input.framing_confirmed}, ${contentHash}, ${input.ip ?? null}
      )
      RETURNING *
    `;
    const attestation = attRows[0] as DeskAttestation;

    const updated = await this.sql`
      UPDATE desk_posts SET
        markdown_body = ${markdownBody},
        sections = ${sectionsJson},
        meta = ${metaJson},
        content_hash = ${contentHash},
        attestation_id = ${attestation.id},
        reviewed_by = ${input.reviewer_user_id},
        version = ${newVersion},
        updated_at = NOW()
      WHERE id = ${prev.id} AND status = 'PUBLISHED' AND version = ${prev.version}
      RETURNING *
    `;
    if (updated.length === 0) {
      throw new McpToolError(
        `Desk post ${input.desk_post_id} changed concurrently`,
        "The post was modified since it was read. Re-fetch it with desk_get and retry the correction.",
      );
    }
    const post = updated[0] as DeskPost;

    await this.sql`
      INSERT INTO desk_post_versions (
        desk_post_id, version, markdown_body, sections, meta, draft_json, content_hash, edited_by, edit_diff
      ) VALUES (
        ${post.id}, ${newVersion}, ${markdownBody}, ${sectionsJson}, ${metaJson}, ${null},
        ${contentHash}, ${input.reviewer_user_id}, ${JSON.stringify(diff)}
      )
    `;

    await this.refreshDraftJson(post);

    await this.auditAppend({
      actor: "md",
      actor_id: input.reviewer_user_id,
      entity_type: "desk_post",
      entity_id: post.id,
      action: "desk_content_corrected",
      before: prev,
      after: post,
      // before/after are stored only as hashes, so the readable diff lives here.
      payload: {
        diff,
        total_distance,
        reason: input.reason,
        previous_content_hash: prev.content_hash,
        new_content_hash: contentHash,
        attestation_id: attestation.id,
        version: newVersion,
        slug: post.slug,
      },
    });

    const fresh = await this.sql`SELECT * FROM desk_posts WHERE id = ${post.id}`;
    return {
      post: (fresh[0] as DeskPost | undefined) ?? post,
      changed: true,
      diff,
      previous_content_hash: prev.content_hash,
      attestation,
    };
  }

  // Confirm a desk post is actually live on kpjmd.com and record it.
  //
  // The fetch and the write live together here ON PURPOSE. If the frontend
  // fetched the page and then called a "record it" tool, that tool would be
  // callable directly with a fabricated result — the confirmation would be worth
  // no more than the checkbox it replaces. Doing both server-side means
  // kpjmd_published_at can only ever be set by a verification that really ran.
  //
  // Idempotent and re-runnable: a later edit or Return Watch append moves
  // content_hash, so re-confirming after re-deploying is the intended flow.
  async confirmKpjmdLive(deskPostId: string, reviewerUserId: string): Promise<KpjmdLiveResult> {
    const user = await this.getUser(reviewerUserId);
    if (!user || user.role !== "md") {
      throw new McpToolError(
        `Reviewer ${reviewerUserId} is not an MD`,
        "Only an MD identity can confirm a kpjmd.com publish.",
      );
    }
    const rows = await this.sql`SELECT * FROM desk_posts WHERE id = ${deskPostId}`;
    if (rows.length === 0) {
      throw new McpToolError(
        `Desk post ${deskPostId} not found`,
        "Use desk_list to find a valid desk post id.",
      );
    }
    const post = rows[0] as DeskPost;
    if (post.status !== "PUBLISHED") {
      throw new McpToolError(
        `Desk post ${deskPostId} is ${post.status}, not PUBLISHED`,
        "Publish the post on ParatrOs before confirming it live on kpjmd.com.",
      );
    }

    const check = await checkKpjmdLive(post.slug, post.content_hash);

    // A failed check changes nothing — no partial state, no optimistic write.
    if (check.ok) {
      await this.sql`
        UPDATE desk_posts SET
          kpjmd_published_at = NOW(),
          kpjmd_url = ${check.url},
          kpjmd_content_hash = ${check.expected_content_hash},
          updated_at = NOW()
        WHERE id = ${deskPostId}
      `;
    }

    await this.auditAppend({
      actor: "md",
      actor_id: reviewerUserId,
      entity_type: "desk_post",
      entity_id: post.id,
      action: check.ok ? "confirm_kpjmd_live" : "confirm_kpjmd_live_failed",
      payload: {
        slug: post.slug,
        url: check.url,
        http_status: check.http_status,
        live_content_hash: check.live_content_hash,
        expected_content_hash: check.expected_content_hash,
        reasons: check.reasons,
      },
    });

    const after = await this.sql`SELECT * FROM desk_posts WHERE id = ${deskPostId}`;
    return { check, post: after[0] as DeskPost };
  }

  // Append a dated Return Watch follow-up to a PUBLISHED post. Identity→gate
  // pattern cloned from retractDeskPost (role re-derived from users, never
  // trusted from the caller) — lower-stakes than the three-part attestation
  // gate, so it does not go through assertCanAttest/evaluatePublishGate.
  async appendDeskPostUpdate(input: AppendUpdateInput): Promise<DeskPostUpdate> {
    const user = await this.getUser(input.author_id);
    if (!user || user.role !== "md") {
      throw new McpToolError(
        `Author ${input.author_id} is not an MD`,
        "Only an MD identity can append a desk post update.",
      );
    }
    const postRows = await this.sql`SELECT * FROM desk_posts WHERE id = ${input.desk_post_id}`;
    if (postRows.length === 0) {
      throw new McpToolError(
        `Desk post ${input.desk_post_id} not found`,
        "Use desk_list to find a valid desk post id.",
      );
    }
    const post = postRows[0] as DeskPost;
    if (post.status !== "PUBLISHED") {
      throw new McpToolError(
        `Desk post ${input.desk_post_id} is ${post.status}, not PUBLISHED`,
        "Updates can only be appended to a PUBLISHED post.",
      );
    }

    const contentHash = hashPayload(input.markdown_body);
    const rows = await this.sql`
      INSERT INTO desk_post_updates (
        desk_post_id, headline, markdown_body, occurred_at, author_id, content_hash
      ) VALUES (
        ${input.desk_post_id}, ${input.headline}, ${input.markdown_body},
        ${input.occurred_at}, ${input.author_id}, ${contentHash}
      )
      RETURNING *
    `;
    const update = rows[0] as DeskPostUpdate;

    await this.refreshDraftJson(post);

    if (input.candidate_id) {
      await this.sql`
        UPDATE desk_candidates
        SET status = 'PROMOTED', decided_at = COALESCE(decided_at, NOW()), updated_at = NOW()
        WHERE id = ${input.candidate_id} AND candidate_kind = 'RETURN_WATCH_UPDATE'
          AND target_desk_post_id = ${input.desk_post_id} AND status IN ('ACCEPTED', 'PROPOSED')
      `;
    }

    await this.auditAppend({
      actor: "md",
      actor_id: input.author_id,
      entity_type: "desk_post_update",
      entity_id: update.id,
      action: "append_update",
      payload: { desk_post_id: input.desk_post_id, content_hash: contentHash, candidate_id: input.candidate_id ?? null },
    });
    return update;
  }

  async listDeskPostUpdates(deskPostId: string): Promise<DeskPostUpdate[]> {
    const rows = await this.sql`
      SELECT * FROM desk_post_updates WHERE desk_post_id = ${deskPostId} ORDER BY occurred_at DESC
    `;
    return rows as DeskPostUpdate[];
  }

  async listDeskPosts(status?: DeskPostStatus, limit = 100): Promise<DeskPostListItem[]> {
    const base = `
      SELECT
        d.*,
        p.full_name   AS athlete_name,
        e.injury_type AS injury_type,
        e.body_part   AS body_part,
        e.laterality  AS laterality,
        p.sport       AS sport
      FROM desk_posts d
      JOIN injury_entities e ON e.id = d.entity_id
      LEFT JOIN players p    ON p.id = e.player_id
    `;
    const rows = status
      ? await this.sql(
          `${base} WHERE d.status = $1 ORDER BY d.updated_at DESC LIMIT $2`,
          [status, limit],
        )
      : await this.sql(`${base} ORDER BY d.updated_at DESC LIMIT $1`, [limit]);
    return rows as DeskPostListItem[];
  }

  async getDeskPost(deskPostId: string): Promise<DeskPostDetail> {
    const postRows = await this.sql`SELECT * FROM desk_posts WHERE id = ${deskPostId}`;
    if (postRows.length === 0) {
      throw new McpToolError(
        `Desk post ${deskPostId} not found`,
        "Use desk_list to find a valid desk post id.",
      );
    }
    const post = postRows[0] as DeskPost;
    const attestations = await this.sql`
      SELECT * FROM desk_attestations
      WHERE desk_post_id = ${deskPostId}
      ORDER BY timestamp DESC
    `;
    return { post, attestations: attestations as DeskAttestation[] };
  }
}
