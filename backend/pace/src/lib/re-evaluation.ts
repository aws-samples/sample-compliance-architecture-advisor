/**
 * Re-evaluation semantics — re-attach prior dispositions across a re-run
 * (pace-review-and-adjudication task 12, Requirements 11.1 / 11.2 / 11.3).
 *
 * WHY THIS EXISTS
 * ---------------
 * When PACE re-runs an evaluation, the assessment phase produces a FRESH set
 * of findings. Some will be the same findings the AI raised last time; some
 * will be new; some prior findings may be gone (the AI phrased/scoped them
 * differently, or the gap no longer exists). A prior human decision — an
 * edit, a signed risk acceptance, a "not applicable" with a justification —
 * is expensive and authoritative, so it must NOT be silently lost, and it
 * must NOT be blindly re-applied to a DIFFERENT finding. This module is the
 * pure, offline-testable core that decides, per prior disposition, which of
 * those two fates applies (Req 11.1 / 11.2).
 *
 * THE PARTITION (the whole job)
 * -----------------------------
 * Given the prior dispositions (each bound to a STABLE finding id) and the
 * current run's findings, `partitionReattachment` splits into three sets:
 *
 *   - matched   — a prior disposition whose finding id EXISTS in the current
 *                 finding set. The same finding recurred, so the decision
 *                 RE-ATTACHES to it (Req 11.1). Carried forward verbatim.
 *   - unmatched — a prior disposition whose finding id is ABSENT from the
 *                 current finding set. The finding it bound to did not recur
 *                 (or recurred phrased differently, deriving a new id), so the
 *                 decision is SURFACED FOR RE-REVIEW — never discarded, never
 *                 force-fitted onto another finding (Req 11.2).
 *   - newFindings — current findings that have NO prior disposition. These are
 *                 findings the last run did not carry a decision for; they get
 *                 NO phantom disposition — a reviewer adjudicates them fresh.
 *
 * IDENTITY IS THE ONLY MATCHER (best-effort, by design)
 * -----------------------------------------------------
 * Matching is by the STABLE finding id from `finding-id.ts`
 * (`deriveFindingId` = sha256 of framework + policyCitation + dimension). This
 * is exactly the identity that survives a re-run when the AI reproduces the
 * same finding (see `finding-id.ts`'s "re-attach" note). It is best-effort:
 * if the AI phrases or scopes a finding differently, its id differs and the
 * prior disposition lands in `unmatched` for re-review — the design's chosen
 * trade-off ("we prefer surfacing conflicts to guaranteeing a match that
 * could mis-bind a human decision to the wrong finding").
 *
 * WHAT THIS MODULE DELIBERATELY DOES NOT DO
 * -----------------------------------------
 * It is PURE — it performs NO writes and NO publish. In particular it does NOT
 * touch the previously published validated-service document. Req 11.3 ("the
 * previously published assessment SHALL remain until the re-run is adjudicated
 * and approved") is satisfied structurally by the rest of the review layer:
 * publication happens ONLY from the approval gate (`lib/approval.ts`), and the
 * re-run path (`send-back` → fresh assessment) never publishes. This module
 * only computes the re-attachment plan; carrying `matched` dispositions
 * forward is a caller concern (`buildReattachWrites` below projects the plan
 * into the writes a caller would apply, but this module still performs no I/O).
 *
 * PURITY / TESTABILITY
 * --------------------
 * Every function here is pure: it takes the prior dispositions and the current
 * findings as arguments and returns a plain result. No DynamoDB, no AWS, no
 * clock. This is what lets the partition invariants be unit-tested offline.
 */

import type { Disposition } from './analysis-schema.js';
import { deriveFindingId } from './finding-id.js';
import type { AdjustableFinding } from './adjusted-verdict.js';
import type { DispositionRecord } from './dynamo-client.js';

/**
 * The minimal shape a current-run finding needs to be matched: its identifying
 * tuple, from which the stable id is derived. Both a raw `GapFinding` and a
 * working finding satisfy this (it is a subset of `AdjustableFinding` /
 * `FindingIdentity`).
 */
export interface ReattachableFinding {
  framework: string;
  policyCitation: string;
  dimension: string;
  /** Optional pre-stamped id; when absent it is derived from the tuple. */
  findingId?: string;
}

/**
 * A prior disposition surfaced for re-review because its finding did not recur
 * (Req 11.2). Carries the finding id it WAS bound to and the disposition
 * itself, so the caller/UI can show the reviewer exactly what decision is now
 * unattached and needs a fresh call. It is NEVER re-applied automatically.
 */
export interface UnmatchedDisposition {
  /** The stable id the prior disposition was bound to (now absent). */
  findingId: string;
  /** The prior human decision, preserved verbatim for re-review. */
  disposition: Disposition;
}

/**
 * A prior disposition that re-attaches to a current finding because the same
 * finding recurred (Req 11.1). The id is unchanged (it is the match key).
 */
export interface MatchedDisposition {
  /** The stable id, present in BOTH the prior dispositions and the new set. */
  findingId: string;
  /** The prior human decision, carried forward onto the recurred finding. */
  disposition: Disposition;
}

/**
 * The result of partitioning prior dispositions against the current run's
 * findings. The three sets are disjoint and together account for every prior
 * disposition (matched ∪ unmatched) and every current finding (matched-target
 * ∪ newFindings) — nothing is dropped, nothing is invented.
 */
export interface ReattachmentPlan {
  /** Prior dispositions whose finding recurred — re-attach (Req 11.1). */
  matched: MatchedDisposition[];
  /**
   * Prior dispositions whose finding did NOT recur — surface for re-review,
   * never discard or blindly apply (Req 11.2).
   */
  unmatched: UnmatchedDisposition[];
  /**
   * Current findings that carry no prior disposition — adjudicated fresh, with
   * NO phantom disposition attached.
   */
  newFindings: Array<ReattachableFinding & { findingId: string }>;
}

/**
 * Resolve a finding's stable id: the pre-stamped `findingId` when present,
 * otherwise derived server-side from its tuple. Never trusts array position;
 * always resolves to content-derived identity.
 */
function idOf(finding: ReattachableFinding): string {
  return finding.findingId ?? deriveFindingId(finding);
}

/**
 * Partition prior dispositions against the current run's findings by STABLE
 * finding id (Req 11.1 / 11.2).
 *
 * This is the heart of task 12. It performs NO I/O and NO writes — it only
 * decides, for each prior disposition, whether the finding it bound to still
 * exists in the current run:
 *
 *   - present  → `matched`   (re-attach the decision to the recurred finding)
 *   - absent   → `unmatched` (surface the decision for re-review; NEVER
 *                             discard it and NEVER apply it to another finding)
 *
 * and, for each current finding, whether a prior decision covers it:
 *
 *   - covered by a prior disposition → its disposition is in `matched`
 *   - not covered                    → `newFindings` (no phantom disposition)
 *
 * INVARIANTS (asserted by the tests):
 *   - IDENTICAL finding set  → every prior disposition is `matched`;
 *     `unmatched` is empty; `newFindings` is empty.
 *   - A REMOVED/CHANGED finding → its prior disposition is `unmatched` (not
 *     discarded, not mis-applied); it never appears in `matched`.
 *   - An ADDED finding → it is a `newFinding` with no disposition; no prior
 *     decision is invented for it (no phantom disposition).
 *   - Binding is by id, so reordering findings or dispositions changes nothing.
 *
 * @param priorDispositions the dispositions recorded before the re-run, each
 *   bound to a finding id (exactly `listDispositions`'s `DispositionRecord[]`).
 * @param currentFindings the findings the re-run's assessment phase produced.
 */
export function partitionReattachment(
  priorDispositions: readonly DispositionRecord[],
  currentFindings: readonly ReattachableFinding[]
): ReattachmentPlan {
  // Index the CURRENT findings by stable id so a prior disposition can look up
  // "does my finding still exist?" in O(1) — by identity, never by position.
  const currentById = new Map<string, ReattachableFinding & { findingId: string }>();
  for (const finding of currentFindings) {
    const findingId = idOf(finding);
    // If the re-run emits the same finding twice (same tuple), the later one
    // wins the slot — matching `indexFindingsById`'s documented behaviour.
    currentById.set(findingId, { ...finding, findingId });
  }

  // The set of finding ids that a prior disposition matched, so we can tell
  // which current findings are genuinely NEW (no prior decision).
  const matchedFindingIds = new Set<string>();

  const matched: MatchedDisposition[] = [];
  const unmatched: UnmatchedDisposition[] = [];

  for (const { findingId, disposition } of priorDispositions) {
    if (currentById.has(findingId)) {
      // The same finding recurred → re-attach the prior decision (Req 11.1).
      matched.push({ findingId, disposition });
      matchedFindingIds.add(findingId);
    } else {
      // The finding did not recur → surface the decision for re-review. It is
      // preserved verbatim and NEVER applied to a different finding (Req 11.2).
      unmatched.push({ findingId, disposition });
    }
  }

  // Current findings with no prior disposition are new — no phantom decision.
  const newFindings: Array<ReattachableFinding & { findingId: string }> = [];
  for (const [findingId, finding] of currentById) {
    if (!matchedFindingIds.has(findingId)) {
      newFindings.push(finding);
    }
  }

  return { matched, unmatched, newFindings };
}

/**
 * A single disposition write the caller should perform to carry a re-attached
 * decision forward onto the re-run's finding set. Pure DATA — this module does
 * NOT perform the write (that is the caller's `putDisposition` seam), so the
 * whole plan stays offline-testable and this module does no I/O.
 */
export interface ReattachWrite {
  findingId: string;
  disposition: Disposition;
}

/**
 * Build the list of disposition writes that carry the MATCHED prior decisions
 * forward onto the current run (Req 11.1). This is deliberately just the
 * `matched` set projected to `{ findingId, disposition }` writes — the
 * `unmatched` decisions are POINTEDLY excluded (they require re-review, so the
 * caller must NOT auto-write them), and `newFindings` get nothing (no phantom
 * disposition).
 *
 * Pure: returns a plan the caller applies via its own `putDisposition` seam.
 * Keeping "what to write" (here) separate from "write it" (the caller) is what
 * lets the re-attach rule be unit-tested with no DynamoDB round-trip.
 */
export function buildReattachWrites(plan: ReattachmentPlan): ReattachWrite[] {
  return plan.matched.map(({ findingId, disposition }) => ({
    findingId,
    disposition,
  }));
}

/**
 * Does a re-attachment plan leave anything requiring human re-review before the
 * re-run can be cleanly approved?
 *
 * Pure predicate: `true` when any prior disposition is `unmatched` (surfaced
 * for re-review, Req 11.2). A caller/UI uses this to flag the re-run as
 * "needs re-review of unattached prior decisions" rather than presenting it as
 * a clean carry-forward. It does not gate anything by itself; the approval gate
 * (`lib/approval.ts`) still independently requires every CURRENT finding to be
 * explicitly dispositioned.
 */
export function hasUnmatchedForReview(plan: ReattachmentPlan): boolean {
  return plan.unmatched.length > 0;
}

/**
 * Narrow the `AdjustableFinding` used elsewhere in the review layer to the
 * `ReattachableFinding` this module needs. Convenience for callers that
 * already hold `AdjustableFinding[]` (e.g. the snapshot/working `gaps`); it is
 * an identity projection since `AdjustableFinding` already carries the tuple.
 */
export function toReattachable(
  finding: AdjustableFinding
): ReattachableFinding {
  return {
    framework: finding.framework,
    policyCitation: finding.policyCitation,
    dimension: finding.dimension,
    ...(finding.findingId !== undefined ? { findingId: finding.findingId } : {}),
  };
}
