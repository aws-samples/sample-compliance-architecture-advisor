/**
 * Pure decision logic for what the dashboard should DO when an evaluation
 * reaches a given assessment status — no React, no DOM — so it is unit-testable
 * in Vitest's default node environment (this repo carries no jsdom /
 * testing-library; component behaviour is verified through pure helpers, the
 * way the rest of pace-ui's suite is — mirrors `lib/review-actions.ts`).
 *
 * Why this exists: after the assess/remediate split a finished assessment lands
 * in `pending_review` (NOT `complete`). Three UI spots previously only
 * recognised `complete`/`failed`, so a `pending_review` evaluation left the
 * dashboard stuck "Evaluating Compliance" forever and hid the New Evaluation
 * button (its active-evaluation id was never cleared). This helper makes
 * `pending_review` a TERMINAL state for the dashboard's "actively evaluating"
 * purposes: the assessment is done, hand off to the review page.
 */

import type { EvaluationStatus } from '../../../shared/src/types/evaluation';

/**
 * The statuses at which polling must stop and the dashboard must stop treating
 * the evaluation as in-flight. `pending_review` joins `complete`/`failed`:
 * assessment is finished, nothing more will progress on the assessment axis.
 */
export const TERMINAL_STATUSES: readonly EvaluationStatus[] = [
  'complete',
  'pending_review',
  'failed',
];

/** True when the status is terminal for assessment (stop polling here). */
export function isTerminalStatus(status: string | undefined | null): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status ?? '');
}

/**
 * What EvaluationStatusDisplay should do for a given status. A single effect
 * reads this so the three outcomes (complete / ready-for-review / failed) stay
 * mutually exclusive and are each handled exactly once.
 *
 *  - `complete`        → call `onComplete(id)` (legacy; results already published).
 *  - `pending_review`  → clear the active evaluation AND navigate to the review
 *                        page. This is the post-split happy path: assessment is
 *                        done, the New Evaluation button returns, and the user
 *                        is routed to adjudicate the findings.
 *  - `failed` (or error) → schedule a delayed clear of the active evaluation so
 *                        the user can read the error first.
 *  - anything else     → `none`: still in flight, show the stepper.
 */
export type StatusAction =
  | { kind: 'none' }
  | { kind: 'complete' }
  | { kind: 'ready_for_review'; reviewPath: string }
  | { kind: 'failed' };

/**
 * The review-page path for an evaluation. Router-relative (NO base prefix):
 * the app runs under basename `/evaluate` and the rest of the app navigates to
 * this exact relative path (DashboardPage / ReviewPage), so the router adds the
 * prefix. Do NOT hardcode `/evaluate/` here.
 */
export function reviewPathFor(evaluationId: string): string {
  return `/evaluations/${evaluationId}/review`;
}

export function resolveStatusAction(
  status: string | undefined | null,
  evaluationId: string,
  hasError = false,
): StatusAction {
  if (status === 'failed' || hasError) {
    return { kind: 'failed' };
  }
  if (status === 'pending_review') {
    return { kind: 'ready_for_review', reviewPath: reviewPathFor(evaluationId) };
  }
  if (status === 'complete') {
    return { kind: 'complete' };
  }
  return { kind: 'none' };
}
