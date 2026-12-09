import { describe, it, expect } from 'vitest';
import type {
  DispositionState,
  ReviewFinding,
} from '../../../shared/src/types/review';
import {
  ACTION_SPECS,
  actionRequiresJustification,
  buildDispositionBody,
  canSubmitAction,
  computeApproveGate,
  detectLinkages,
  findingsForFramework,
  frameworksOf,
  hasReviewRecord,
  isReadOnlyReview,
  linkedFindingIds,
} from './review-actions';

// --- Fixtures ---------------------------------------------------------------

function finding(
  overrides: Partial<ReviewFinding> & Pick<ReviewFinding, 'findingId' | 'framework'>,
): ReviewFinding {
  return {
    dimension: 'Access Control',
    finding: 'Some gap',
    policyCitation: 'AC-2',
    severity: 'high',
    disposition: null,
    ...overrides,
  };
}

function dispositioned(
  overrides: Partial<ReviewFinding> & Pick<ReviewFinding, 'findingId' | 'framework'>,
  state: DispositionState = 'open',
  followUp = false,
): ReviewFinding {
  return finding({
    ...overrides,
    disposition: {
      state,
      decidedBy: 'reviewer@example.com',
      decidedAt: '2024-01-01T00:00:00Z',
      followUp,
      editedFromOriginal: false,
    },
  });
}

// --- UI labels vs. stored codes (design contract) ---------------------------

describe('ACTION_SPECS — verbatim labels and stored codes', () => {
  it('maps the finalized labels to the stable disposition codes', () => {
    expect(ACTION_SPECS.accept.label).toBe('Confirm');
    expect(ACTION_SPECS.accept.disposition).toBe('open');

    expect(ACTION_SPECS.risk_accepted.label).toBe('Accept Risk');
    expect(ACTION_SPECS.risk_accepted.disposition).toBe('risk_accepted');

    expect(ACTION_SPECS.not_applicable.label).toBe('Not Applicable');
    expect(ACTION_SPECS.not_applicable.disposition).toBe('not_applicable');

    expect(ACTION_SPECS.compensating_control.label).toBe('Covered Elsewhere');
    expect(ACTION_SPECS.compensating_control.disposition).toBe(
      'compensating_control',
    );

    expect(ACTION_SPECS.dismiss.label).toBe('Reject');
    expect(ACTION_SPECS.dismiss.disposition).toBe('dismissed');

    expect(ACTION_SPECS.flag.label).toBe('Flag');
    expect(ACTION_SPECS.flag.disposition).toBeNull();

    expect(ACTION_SPECS.edit.label).toBe('Edit');
    expect(ACTION_SPECS.edit.disposition).toBeNull();
  });

  it('carries the design tooltips', () => {
    expect(ACTION_SPECS.accept.tooltip).toContain('keep it open and remediate');
    expect(ACTION_SPECS.flag.tooltip).toContain('blocks approval until resolved');
  });
});

// --- Disposition-body building (action discriminator + justification) -------

describe('buildDispositionBody', () => {
  it('accept → {action:"accept"} with no justification', () => {
    expect(buildDispositionBody('accept')).toEqual({ action: 'accept' });
  });

  it('dismiss carries the action discriminator and trimmed justification', () => {
    const body = buildDispositionBody('dismiss', { justification: '  duplicate  ' });
    expect(body).toEqual({ action: 'dismiss', justification: 'duplicate' });
  });

  it('not_applicable carries justification', () => {
    expect(
      buildDispositionBody('not_applicable', { justification: 'not in scope' }),
    ).toEqual({ action: 'not_applicable', justification: 'not in scope' });
  });

  it('compensating_control carries the control description as justification', () => {
    expect(
      buildDispositionBody('compensating_control', {
        justification: 'covered by SCP',
      }),
    ).toEqual({ action: 'compensating_control', justification: 'covered by SCP' });
  });

  it('risk_accepted always carries authority and expiry', () => {
    expect(
      buildDispositionBody('risk_accepted', {
        justification: 'accepted',
        authorityRef: 'AO-memo-12',
        expiry: '2099-12-31',
      }),
    ).toEqual({
      action: 'risk_accepted',
      justification: 'accepted',
      authorityRef: 'AO-memo-12',
      expiry: '2099-12-31',
    });
  });

  it('flag omits justification when blank, includes it when given', () => {
    expect(buildDispositionBody('flag')).toEqual({ action: 'flag' });
    expect(buildDispositionBody('flag', { justification: 'unsure' })).toEqual({
      action: 'flag',
      justification: 'unsure',
    });
  });

  it('unflag → {action:"unflag"}', () => {
    expect(buildDispositionBody('unflag')).toEqual({ action: 'unflag' });
  });

  it('edit carries the edit payload and optional justification', () => {
    expect(
      buildDispositionBody('edit', {
        edit: { severity: 'low' },
        justification: 'downgraded',
      }),
    ).toEqual({ action: 'edit', edit: { severity: 'low' }, justification: 'downgraded' });
  });
});

// --- Justification gating (mirror the server's requirement) -----------------

describe('canSubmitAction / actionRequiresJustification', () => {
  it('requires a non-empty justification for dismiss/N-A/compensating', () => {
    for (const key of [
      'dismiss',
      'not_applicable',
      'compensating_control',
    ] as const) {
      expect(actionRequiresJustification(key)).toBe(true);
      expect(canSubmitAction(key, '')).toBe(false);
      expect(canSubmitAction(key, '   ')).toBe(false);
      expect(canSubmitAction(key, 'because')).toBe(true);
    }
  });

  it('requires justification, authority, and expiry for accepted risk', () => {
    expect(canSubmitAction('risk_accepted', 'because')).toBe(false);
    expect(
      canSubmitAction('risk_accepted', 'because', {
        authorityRef: 'AO-memo-12',
      }),
    ).toBe(false);
    expect(
      canSubmitAction('risk_accepted', 'because', {
        authorityRef: 'AO-memo-12',
        expiry: '2020-01-01',
      }),
    ).toBe(false);
    expect(
      canSubmitAction('risk_accepted', 'because', {
        authorityRef: 'AO-memo-12',
        expiry: '2099-12-31',
      }),
    ).toBe(true);
  });

  it('does not require justification for accept/flag/unflag/edit', () => {
    for (const key of ['accept', 'flag', 'unflag', 'edit'] as const) {
      expect(actionRequiresJustification(key)).toBe(false);
      expect(canSubmitAction(key, '')).toBe(true);
    }
  });
});

// --- Framework grouping -----------------------------------------------------

describe('framework grouping', () => {
  it('lists framework keys stable-sorted', () => {
    expect(
      frameworksOf({ 'FedRAMP High': 'approved', CMMC: 'not_approved' }),
    ).toEqual(['CMMC', 'FedRAMP High']);
  });

  it('scopes findings to their framework', () => {
    const findings = [
      finding({ findingId: 'a', framework: 'FedRAMP High' }),
      finding({ findingId: 'b', framework: 'CMMC' }),
      finding({ findingId: 'c', framework: 'FedRAMP High' }),
    ];
    expect(findingsForFramework(findings, 'FedRAMP High').map((f) => f.findingId)).toEqual(
      ['a', 'c'],
    );
  });
});

// --- Multi-framework linkage detection (Req 5.8 fallback) -------------------

describe('detectLinkages / linkedFindingIds', () => {
  it('groups findings sharing dimension+citation across frameworks', () => {
    const findings = [
      finding({ findingId: 'a', framework: 'FedRAMP High', dimension: 'Encryption', policyCitation: 'SC-13' }),
      finding({ findingId: 'b', framework: 'CMMC', dimension: 'Encryption', policyCitation: 'SC-13' }),
      finding({ findingId: 'c', framework: 'NIST', dimension: 'Logging', policyCitation: 'AU-2' }),
    ];
    const linkages = detectLinkages(findings);
    expect(linkages).toHaveLength(1);
    expect(linkages[0].findingIds.sort()).toEqual(['a', 'b']);
  });

  it('does not link findings that share content within one framework only', () => {
    const findings = [
      finding({ findingId: 'a', framework: 'FedRAMP High', dimension: 'Encryption', policyCitation: 'SC-13' }),
      finding({ findingId: 'b', framework: 'FedRAMP High', dimension: 'Encryption', policyCitation: 'SC-13' }),
    ];
    expect(detectLinkages(findings)).toHaveLength(0);
  });

  it('returns the other findingIds linked to a given finding', () => {
    const findings = [
      finding({ findingId: 'a', framework: 'FedRAMP High', dimension: 'Encryption', policyCitation: 'SC-13' }),
      finding({ findingId: 'b', framework: 'CMMC', dimension: 'Encryption', policyCitation: 'SC-13' }),
    ];
    expect(linkedFindingIds('a', findings)).toEqual(['b']);
    expect(linkedFindingIds('b', findings)).toEqual(['a']);
  });

  it('prefers a server-provided linkage list over client detection', () => {
    // Distinct dimension+citation, so client detection would find NO link —
    // only the server-provided list ties them together.
    const findings = [
      finding({ findingId: 'a', framework: 'FedRAMP High', dimension: 'Encryption', policyCitation: 'SC-13' }),
      finding({ findingId: 'b', framework: 'CMMC', dimension: 'Logging', policyCitation: 'AU-2' }),
    ];
    const server = [{ key: 'k', findingIds: ['a', 'b'] }];
    expect(linkedFindingIds('a', findings, server)).toEqual(['b']);
    expect(linkedFindingIds('a', findings)).toEqual([]);
  });
});

// --- Approve gate (mirrors the server gate, Req 6.1) ------------------------

describe('computeApproveGate', () => {
  it('blocks approval while any finding is undispositioned', () => {
    const findings = [
      dispositioned({ findingId: 'a', framework: 'F' }, 'open'),
      finding({ findingId: 'b', framework: 'F' }), // null disposition
    ];
    const gate = computeApproveGate(findings);
    expect(gate.canApprove).toBe(false);
    expect(gate.undispositionedCount).toBe(1);
    expect(gate.reason).toMatch(/not yet reviewed/);
  });

  it('blocks approval while any finding is flagged for follow-up', () => {
    const findings = [
      dispositioned({ findingId: 'a', framework: 'F' }, 'open', true), // flagged
      dispositioned({ findingId: 'b', framework: 'F' }, 'open'),
    ];
    const gate = computeApproveGate(findings);
    expect(gate.canApprove).toBe(false);
    expect(gate.flaggedCount).toBe(1);
    expect(gate.reason).toMatch(/flagged for follow-up/);
  });

  it('enables approval when all findings are dispositioned and none flagged', () => {
    const findings = [
      dispositioned({ findingId: 'a', framework: 'F' }, 'open'),
      dispositioned({ findingId: 'b', framework: 'F' }, 'not_applicable'),
      dispositioned({ findingId: 'c', framework: 'G' }, 'risk_accepted'),
    ];
    const gate = computeApproveGate(findings);
    expect(gate.canApprove).toBe(true);
    expect(gate.reason).toBeNull();
  });
});

// A finalized review (published/rejected) renders read-only; the active states
// stay editable. Pins the read-only gate the review page branches on.
describe('isReadOnlyReview', () => {
  it('is read-only once published', () => {
    expect(isReadOnlyReview('published')).toBe(true);
  });

  it('is read-only once rejected', () => {
    expect(isReadOnlyReview('rejected')).toBe(true);
  });

  it('is editable while pending_review', () => {
    expect(isReadOnlyReview('pending_review')).toBe(false);
  });

  it('is editable while in_review', () => {
    expect(isReadOnlyReview('in_review')).toBe(false);
  });

  it('is editable (not read-only) when the status is unknown/undefined', () => {
    expect(isReadOnlyReview(undefined)).toBe(false);
  });
});

// Gates the "View review record" link on the results screen: a published eval
// has a finalized record published to the KB; the active states and an absent
// status do not, so no link is shown (fail safe — no crash).
describe('hasReviewRecord', () => {
  it('has a record once published', () => {
    expect(hasReviewRecord('published')).toBe(true);
  });

  it('has no record while pending_review', () => {
    expect(hasReviewRecord('pending_review')).toBe(false);
  });

  it('has no record while in_review', () => {
    expect(hasReviewRecord('in_review')).toBe(false);
  });

  it('has no record when rejected', () => {
    expect(hasReviewRecord('rejected')).toBe(false);
  });

  it('has no record when the status is absent (list not loaded)', () => {
    expect(hasReviewRecord(undefined)).toBe(false);
  });
});
