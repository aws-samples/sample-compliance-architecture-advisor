// renderMarkdown/collectFrameworks/slugify tests, including the #99
// regression pin. The module builds S3/BedrockAgent clients at load
// time, so AWS_REGION is set first; no credentials are needed because
// nothing is ever sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.AWS_REGION = 'us-east-1';

const { renderMarkdown, collectFrameworks, slugify } = await import(
  './validated-service-publisher.js'
);
type AnalysisOutput = import('./analysis-schema.js').AnalysisOutput;

function results(overrides: Partial<AnalysisOutput> = {}): AnalysisOutput {
  return {
    frameworkVerdicts: [],
    gaps: [],
    strengths: [],
    costOptimizations: [],
    roiAnalysis: {
      remediationCost: 'Low',
      riskReduction: 'High',
      productivityGains: 'Minimal',
      timeToValue: 'Days',
    },
    frameworkOverlap: [],
    remediationSteps: [],
    ...overrides,
  } as AnalysisOutput;
}

function gap(over: Record<string, unknown> = {}) {
  return {
    dimension: 'Encryption at rest',
    finding: 'The bucket does not enforce a customer-managed KMS key.',
    policyCitation: 'NIST 800-171 3.13.10 - Key Management',
    framework: 'NIST 800-171',
    severity: 'medium',
    isMitigatable: true,
    ...over,
  } as AnalysisOutput['gaps'][number];
}

function strength(over: Record<string, unknown> = {}) {
  return {
    dimension: 'Access logging',
    finding: 'Server access logging is enabled by default.',
    policyCitation: 'NIST 800-171 3.3.1 - Audit Records',
    framework: 'NIST 800-171',
    ...over,
  } as AnalysisOutput['strengths'][number];
}

function opts(over: Record<string, unknown> = {}) {
  return {
    bucket: 'policy-bucket',
    prefix: 'validated-services/',
    kbId: '',
    dataSourceId: '',
    serviceName: 'Amazon S3',
    evaluatedBy: 'user-1',
    evaluationId: 'eval-1',
    results: results(),
    ...over,
  } as Parameters<typeof renderMarkdown>[0];
}

function frameworksBlock(markdown: string): string {
  // Everything from the `frameworks:` key up to the closing `---`.
  const match = markdown.match(/^frameworks:.*?(?=\n---)/ms);
  assert.ok(match, 'frontmatter should contain a frameworks key');
  return match[0];
}

// ---------------------------------------------------------------------
// #99 regression pin
// ---------------------------------------------------------------------

test('#99: frameworks come from the structured field, not the citation prefix', () => {
  const markdown = renderMarkdown(
    opts({
      results: results({
        gaps: [
          gap(),
          gap({
            framework: 'CMMC Level 3',
            policyCitation: 'CMMC Level 3 AC.L2-3.1.1 - Access Control',
          }),
        ],
        strengths: [strength()],
      }),
    }),
  );

  // The OLD implementation took the first whitespace-delimited token of
  // policyCitation, producing "NIST" and "CMMC". Assert the exact block
  // so a regression to first-token parsing fails here.
  assert.equal(
    frameworksBlock(markdown),
    'frameworks:\n  - NIST 800-171\n  - CMMC Level 3',
  );
  assert.equal(markdown.includes('\n  - NIST\n'), false);
  assert.equal(markdown.includes('\n  - CMMC\n'), false);
});

test('#99: framework names are de-duplicated across gaps and strengths', () => {
  const frameworks = collectFrameworks(
    results({
      gaps: [gap(), gap({ dimension: 'Key rotation' })],
      strengths: [strength(), strength({ dimension: 'Versioning' })],
    }),
  );
  assert.deepEqual(frameworks, ['NIST 800-171']);
});

test('#99: a strength with no framework contributes nothing', () => {
  // StrengthFindingSchema.framework is OPTIONAL, so the value can be
  // absent; it must not emit an empty YAML list item.
  const frameworks = collectFrameworks(
    results({
      gaps: [gap()],
      strengths: [strength({ framework: undefined }), strength({ framework: '  ' })],
    }),
  );
  assert.deepEqual(frameworks, ['NIST 800-171']);
});

test('#99: a strength framework absent from any gap is still collected', () => {
  const frameworks = collectFrameworks(
    results({
      gaps: [gap()],
      strengths: [strength({ framework: 'FedRAMP High' })],
    }),
  );
  assert.deepEqual(frameworks, ['NIST 800-171', 'FedRAMP High']);
});

test('an empty framework list renders as an empty YAML list, not null', () => {
  const markdown = renderMarkdown(opts());
  assert.equal(frameworksBlock(markdown), 'frameworks: []');
});

// ---------------------------------------------------------------------
// status ladder
// ---------------------------------------------------------------------

test('no gaps yields status approved', () => {
  const markdown = renderMarkdown(opts());
  assert.match(markdown, /^status: approved$/m);
  assert.match(markdown, /^## Status: approved$/m);
});

test('a MITIGATABLE critical or high gap yields status conditionally_approved', () => {
  // Under the ONE canonical rule (verdict.ts), a critical/high gap is only
  // a hard stop when isMitigatable === false. The gap() builder defaults
  // isMitigatable: true, so these are NOT hard stops — this is the exact
  // divergence fix (the old severity-only rule published not_approved here).
  for (const severity of ['critical', 'high']) {
    const markdown = renderMarkdown(
      opts({ results: results({ gaps: [gap({ severity })] }) }),
    );
    assert.match(
      markdown,
      /^status: conditionally_approved$/m,
      `severity=${severity}`,
    );
  }
});

test('a NON-mitigatable critical or high gap yields status not_approved', () => {
  // A true hard stop: critical/high AND isMitigatable === false.
  for (const severity of ['critical', 'high']) {
    const markdown = renderMarkdown(
      opts({
        results: results({
          gaps: [gap({ severity, isMitigatable: false })],
        }),
      }),
    );
    assert.match(markdown, /^status: not_approved$/m, `severity=${severity}`);
  }
});

test('only medium or low gaps yield status conditionally_approved', () => {
  for (const severity of ['medium', 'low']) {
    const markdown = renderMarkdown(
      opts({ results: results({ gaps: [gap({ severity })] }) }),
    );
    assert.match(
      markdown,
      /^status: conditionally_approved$/m,
      `severity=${severity}`,
    );
  }
});

test('a mix of MITIGATABLE gaps (any severity) yields conditionally_approved', () => {
  // No hard stop present (all mitigatable), so a mitigatable high among
  // medium gaps is conditionally_approved under the canonical rule — the
  // old severity-only rule would have published not_approved.
  const markdown = renderMarkdown(
    opts({
      results: results({
        gaps: [gap({ severity: 'medium' }), gap({ severity: 'high' })],
      }),
    }),
  );
  assert.match(markdown, /^status: conditionally_approved$/m);
});

test('a NON-mitigatable high among medium gaps yields not_approved', () => {
  // One genuine hard stop drives the whole document to not_approved.
  const markdown = renderMarkdown(
    opts({
      results: results({
        gaps: [
          gap({ severity: 'medium' }),
          gap({ severity: 'high', isMitigatable: false }),
        ],
      }),
    }),
  );
  assert.match(markdown, /^status: not_approved$/m);
});

test('published status matches the on-screen ladder for a mitigatable critical gap (anti-divergence)', () => {
  // Explicit regression guard for the display-vs-published divergence.
  // A single mitigatable critical gap: the on-screen canonical verdict is
  // conditionally_approved, and the published document must now agree.
  // Under the OLD severity-only rule this document published not_approved.
  const markdown = renderMarkdown(
    opts({
      results: results({
        gaps: [gap({ severity: 'critical', isMitigatable: true })],
      }),
    }),
  );
  assert.match(markdown, /^status: conditionally_approved$/m);
  assert.match(markdown, /^## Status: conditionally_approved$/m);
  assert.doesNotMatch(markdown, /^status: not_approved$/m);
});

test('a mitigatable accepted risk remains conditionally approved', () => {
  const acceptedRisk = gap({
    disposition: {
      state: 'risk_accepted',
      justification: 'Accepted temporarily.',
      authorityRef: 'AO-memo-2026-015',
      expiry: '2099-12-31',
      decidedBy: 'reviewer-1',
      decidedAt: '2026-01-01T00:00:00.000Z',
    },
  });
  const markdown = renderMarkdown(
    opts({ results: results({ gaps: [acceptedRisk] }) }),
  );
  assert.match(markdown, /^status: conditionally_approved$/m);
  assert.match(markdown, /requirement remains unmet/);
});

// ---------------------------------------------------------------------
// slugify + body
// ---------------------------------------------------------------------

test('slugify lowercases and collapses non-alphanumerics', () => {
  assert.equal(slugify('Amazon S3'), 'amazon-s3');
  assert.equal(slugify('Amazon S3 (GovCloud)'), 'amazon-s3-govcloud');
  assert.equal(slugify('  AWS  Lambda!! '), 'aws-lambda');
  assert.equal(slugify('EC2'), 'ec2');
});

test('the frontmatter carries the service, slug and evaluator', () => {
  const markdown = renderMarkdown(
    opts({ serviceName: 'Amazon S3 (GovCloud)', evaluatedBy: 'architect-7' }),
  );
  assert.match(markdown, /^service: Amazon S3 \(GovCloud\)$/m);
  assert.match(markdown, /^slug: amazon-s3-govcloud$/m);
  assert.match(markdown, /^evaluated_by: architect-7$/m);
  assert.match(markdown, /^evaluated_date: \d{4}-\d{2}-\d{2}$/m);
});

test('empty sections render a placeholder instead of collapsing', () => {
  const markdown = renderMarkdown(opts());
  assert.match(markdown, /## Strengths\n_\(none recorded\)_/);
  assert.match(markdown, /## Gaps & Required Controls\n_\(none recorded\)_/);
  assert.match(markdown, /## Remediation Steps\n> \*\*AI-generated, not reviewed\.\*\*[^\n]*\n\n_\(none recorded\)_/);
});

test('gaps and strengths render with their citations', () => {
  const markdown = renderMarkdown(
    opts({ results: results({ gaps: [gap()], strengths: [strength()] }) }),
  );
  assert.match(
    markdown,
    /- \*\*Encryption at rest\*\* \(medium\): The bucket does not enforce a customer-managed KMS key\. — _NIST 800-171 3\.13\.10 - Key Management_/,
  );
  assert.match(markdown, /- \*\*Access logging\*\*: Server access logging/);
});

// ---------------------------------------------------------------------
// Adjudicated exclusions are not written into the grounding document. N/A and
// compensating-control findings are preserved in the review/audit record but
// omitted here to avoid mis-grounding. Accepted risk follows a different path:
// it remains a counted gap and renders above with an explicit unmet marker.
// ---------------------------------------------------------------------

test('the published document has NO Adjudicated Exclusions section', () => {
  const markdown = renderMarkdown(opts());
  assert.doesNotMatch(markdown, /## Adjudicated Exclusions/);
});

test('an N/A exclusion is NOT rendered anywhere and is not an open gap', () => {
  const markdown = renderMarkdown(
    opts({
      // The published gaps are the SURVIVING open findings only; the N/A
      // finding is NOT among them and must not appear in the document at all.
      results: results({ gaps: [] }),
      exclusions: [
        {
          state: 'not_applicable',
          framework: 'CMMC Level 3',
          dimension: 'Physical access',
          finding: 'Data-center physical controls are not enforced by the service.',
          policyCitation: 'CMMC Level 3 PE.L2-3.10.1',
          justification: 'Physical security is inherited from the AWS region.',
        },
      ],
    }),
  );
  // No exclusions section, and the excluded finding/justification appear nowhere.
  assert.doesNotMatch(markdown, /## Adjudicated Exclusions/);
  assert.doesNotMatch(markdown, /Data-center physical controls/);
  assert.doesNotMatch(markdown, /Physical security is inherited from the AWS region/);
  // It is NOT rendered as an open gap either.
  assert.match(markdown, /## Gaps & Required Controls\n_\(none recorded\)_/);
  // An N/A exclusion does not affect the verdict — no open gaps → approved.
  assert.match(markdown, /^status: approved$/m);
});

test('accepted risk is rendered as a counted unmet requirement with evidence', () => {
  const acceptedRisk = gap({
    severity: 'high',
    isMitigatable: false,
    dimension: 'MFA',
    finding: 'The service does not enforce hardware MFA for all principals.',
    policyCitation: 'NIST 800-171 3.5.3',
    disposition: {
      state: 'risk_accepted',
      justification: 'Accepted for the pilot; software MFA in use.',
      authorityRef: 'AO-memo-2026-014',
      expiry: '2099-12-31',
      decidedBy: 'reviewer-1',
      decidedAt: '2026-01-01T00:00:00.000Z',
    },
  });
  const markdown = renderMarkdown(
    opts({ results: results({ gaps: [acceptedRisk] }) }),
  );

  assert.match(markdown, /^status: not_approved$/m);
  assert.match(markdown, /does not enforce hardware MFA/);
  assert.match(markdown, /Risk accepted until 2099-12-31/);
  assert.match(markdown, /AO-memo-2026-014/);
  assert.match(markdown, /Accepted for the pilot; software MFA in use/);
  assert.match(markdown, /requirement remains unmet/);
  assert.doesNotMatch(markdown, /## Adjudicated Exclusions/);
});

test('true exclusions do not change status, which comes from counted gaps', () => {
  // A non-mitigatable critical finding that has been marked N/A must NOT drive
  // the document to not_approved: it is excluded from the verdict. The only
  // OPEN gap is a mitigatable medium, so the adjusted status is
  // conditionally_approved — proving the published status reflects the
  // ADJUDICATED posture, not the raw finding set. (Still true with the section
  // removed: the excluded finding is simply absent from the document.)
  const markdown = renderMarkdown(
    opts({
      results: results({ gaps: [gap({ severity: 'medium', isMitigatable: true })] }),
      exclusions: [
        {
          state: 'not_applicable',
          framework: 'FedRAMP High',
          dimension: 'Boundary protection',
          finding: 'A non-mitigatable critical control is not met by the service.',
          policyCitation: 'FedRAMP High SC-7',
          justification: 'Control is inherited from the platform boundary.',
        },
      ],
    }),
  );
  assert.match(markdown, /^status: conditionally_approved$/m);
  assert.doesNotMatch(markdown, /^status: not_approved$/m);
  // The excluded finding is absent from the document.
  assert.doesNotMatch(markdown, /A non-mitigatable critical control is not met/);
});

test('a compensating control is NOT rendered in the document', () => {
  const markdown = renderMarkdown(
    opts({
      results: results({ gaps: [] }),
      exclusions: [
        {
          state: 'compensating_control',
          framework: 'NIST 800-171',
          dimension: 'Session lock',
          finding: 'The service does not natively lock idle sessions.',
          policyCitation: 'NIST 800-171 3.1.10',
          justification: 'Enforced by the corporate SSO idle-timeout policy.',
        },
      ],
    }),
  );
  assert.doesNotMatch(markdown, /## Adjudicated Exclusions/);
  assert.doesNotMatch(markdown, /Compensating Control/);
  assert.doesNotMatch(markdown, /does not natively lock idle sessions/);
});
