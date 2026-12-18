/**
 * Pure publish-progress logic — no React, no DOM — so it is unit-testable in
 * Vitest's default node environment (this repo carries no jsdom; component
 * behaviour is verified through pure helpers, the way the rest of pace-ui's
 * suite is — mirrors `lib/review-actions.ts` and `lib/evaluation-status-actions.ts`).
 *
 * Why this exists: the POST /approve route returns 202 and an async worker
 * remediates the open gaps and publishes. The 202 resolves in ~0.2s, so the
 * review page needs to keep polling AFTER the mutation to surface real
 * progress and the eventual outcome, instead of silently re-rendering. This
 * helper resolves the current publish phase from the two authoritative axes
 * the backend moves:
 *
 *  - `reviewStatus` (review lifecycle): reaches `published` on success.
 *  - `status` (assessment axis): goes to `failed` on fail-closed remediation.
 *
 * `published` wins over `failed` if they ever co-occur (a published result is
 * terminal-success and must never be shown as a failure).
 */

import type {
  EvaluationStatus,
  ReviewStatus,
} from '../../../shared/src/types/evaluation';

/**
 * The publish phase the UI should render.
 *
 *  - `idle`       → not publishing; show the normal actions bar.
 *  - `publishing` → the async worker is remediating + publishing; poll on.
 *  - `published`  → success (reviewStatus `published`); stop polling.
 *  - `failed`     → fail-closed (assessment status `failed`); stop, allow retry.
 */
export type PublishPhase = 'idle' | 'publishing' | 'published' | 'failed';

export interface PublishProgressInput {
  /** True once the publish has been initiated (optimistic local flag). */
  initiated: boolean;
  /** Review lifecycle state from the (refetched) review query. */
  reviewStatus: ReviewStatus | undefined | null;
  /** Assessment status from the status endpoint. */
  status: EvaluationStatus | string | undefined | null;
}

/**
 * Resolve the current publish phase from the optimistic `initiated` flag plus
 * the two polled axes. `published` is terminal-success; `failed` is
 * terminal-failure; otherwise, while initiated, we are still `publishing`.
 */
export function resolvePublishPhase({
  initiated,
  reviewStatus,
  status,
}: PublishProgressInput): PublishPhase {
  // Success is terminal and takes precedence over any failure signal.
  if (reviewStatus === 'published') return 'published';
  if (!initiated) return 'idle';
  if (status === 'failed') return 'failed';
  return 'publishing';
}

/** True once the publish phase is terminal — stop the polling interval here. */
export function isPublishTerminal(phase: PublishPhase): boolean {
  return phase === 'published' || phase === 'failed';
}

/**
 * Whether polling should continue for a resolved phase. Mirrors
 * `statusRefetchInterval` in useEvaluationStatus: only `publishing` keeps
 * polling; `idle` has nothing to poll and the terminal phases stop.
 */
export function shouldPollPublish(phase: PublishPhase): boolean {
  return phase === 'publishing';
}
