// Unit tests for multi-framework linkage DETECTION (task 5.5, Req 5.8).
//
// The functions under test (`detectFrameworkLinkages`, `linkedFindingIds`)
// are PURE — they take an AnalysisOutput-shaped object and return groups /
// sibling-id lists with no I/O, no AWS, no network, no module mocking (Node 20
// built-in test runner). So they are exercised directly.
//
// What linkage detection MUST guarantee (and is asserted below):
//   - SHARED-FINDING: two gaps with the SAME canonical (dimension, citation)
//     under DIFFERENT frameworks are grouped (source 'shared-finding') with
//     BOTH derived ids; unrelated gaps are not grouped.
//   - FRAMEWORK-OVERLAP: a frameworkOverlap entry links the matching gaps
//     (source 'framework-overlap') tagged with the requirement.
//   - NO FALSE LINK: a single-framework finding with no overlap yields nothing.
//   - NORMALIZATION: whitespace-only differences still group; CASE differences
//     in the citation do NOT (consistent with task 3 / finding-id).
//   - linkedFindingIds: sibling ids for a linked finding; [] for an unlinked
//     finding; [] for an unknown id.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  detectFrameworkLinkages,
  linkedFindingIds,
} from './framework-linkage.js';
import { deriveFindingId } from './finding-id.js';
import type { AnalysisOutput } from './analysis-schema.js';

// A minimal gap builder — only the fields linkage detection reads (dimension,
// policyCitation, framework) matter; the rest satisfy the type.
function gap(overrides: Partial<AnalysisOutput['gaps'][number]> = {}) {
  return {
    dimension: 'Access Control',
    finding: 'MFA is not enforced for privileged accounts in this environment.',
    policyCitation: 'AC-2',
    framework: 'NIST 800-171',
    severity: 'high' as const,
    isMitigatable: true,
    ...overrides,
  };
}

// Wrap gaps (+ optional overlap) into the shape the detector accepts.
function results(
  gaps: Array<ReturnType<typeof gap>>,
  frameworkOverlap: AnalysisOutput['frameworkOverlap'] = []
): Pick<AnalysisOutput, 'gaps' | 'frameworkOverlap'> {
  return { gaps, frameworkOverlap };
}

// ---------------------------------------------------------------------------
// Rule 1: shared-finding (same dimension+citation across frameworks)
// ---------------------------------------------------------------------------

test('two gaps sharing dimension+citation under different frameworks are grouped (shared-finding)', () => {
  const nist = gap({ framework: 'NIST 800-171' });
  const cmmc = gap({ framework: 'CMMC' });

  const linkages = detectFrameworkLinkages(results([nist, cmmc]));

  assert.equal(linkages.length, 1);
  const [link] = linkages;
  assert.equal(link.source, 'shared-finding');
  assert.deepEqual(link.frameworks, ['NIST 800-171', 'CMMC']);
  assert.deepEqual(
    [...link.findingIds].sort(),
    [deriveFindingId(nist), deriveFindingId(cmmc)].sort()
  );
});

test('unrelated gaps (different citation) are NOT grouped', () => {
  const a = gap({ framework: 'NIST 800-171', policyCitation: 'AC-2' });
  const b = gap({ framework: 'CMMC', policyCitation: 'SC-7' });

  const linkages = detectFrameworkLinkages(results([a, b]));

  assert.equal(linkages.length, 0);
});

test('same dimension but different citation does NOT link (both fields required)', () => {
  // Two frameworks both having an "Access Control" dimension is common and must
  // NOT imply the same control — the citation differs, so no linkage.
  const a = gap({ framework: 'NIST 800-171', dimension: 'Access Control', policyCitation: 'AC-2' });
  const b = gap({ framework: 'CMMC', dimension: 'Access Control', policyCitation: 'AC.L2-3.1.1' });

  assert.equal(detectFrameworkLinkages(results([a, b])).length, 0);
});

test('same control confined to ONE framework is not a linkage', () => {
  // Two gaps, same framework, same control — nothing to apply "across
  // frameworks", so no group.
  const a = gap({ framework: 'NIST 800-171', dimension: 'Access Control', policyCitation: 'AC-2' });
  const b = gap({ framework: 'NIST 800-171', dimension: 'Access Control', policyCitation: 'AC-2' });

  assert.equal(detectFrameworkLinkages(results([a, b])).length, 0);
});

test('a single-framework finding with no overlap yields no linkage', () => {
  assert.equal(detectFrameworkLinkages(results([gap()])).length, 0);
  assert.equal(detectFrameworkLinkages(results([])).length, 0);
});

// ---------------------------------------------------------------------------
// Rule 2: framework-overlap (the AI's own signal)
// ---------------------------------------------------------------------------

test('a frameworkOverlap entry links the matching gaps (framework-overlap) tagged with the requirement', () => {
  // Two gaps under the two named frameworks, each matching the overlap
  // requirement on its dimension. Their citations differ, so rule 1 would NOT
  // link them — only the AI's overlap signal does.
  const nist = gap({
    framework: 'NIST 800-171',
    dimension: 'Encryption at Rest',
    policyCitation: 'SC-28',
  });
  const iso = gap({
    framework: 'ISO 27001',
    dimension: 'Encryption at Rest',
    policyCitation: 'A.10.1.1',
  });

  const linkages = detectFrameworkLinkages(
    results([nist, iso], [
      {
        requirement: 'Encryption at Rest',
        frameworks: ['NIST 800-171', 'ISO 27001'],
        sharedImplementation: 'Enable KMS encryption on the storage layer.',
      },
    ])
  );

  assert.equal(linkages.length, 1);
  const [link] = linkages;
  assert.equal(link.source, 'framework-overlap');
  assert.equal(link.key, 'Encryption at Rest');
  assert.deepEqual(link.frameworks, ['NIST 800-171', 'ISO 27001']);
  assert.deepEqual(
    [...link.findingIds].sort(),
    [deriveFindingId(nist), deriveFindingId(iso)].sort()
  );
});

test('overlap that matches only ONE framework yields no linkage', () => {
  const nist = gap({
    framework: 'NIST 800-171',
    dimension: 'Encryption at Rest',
    policyCitation: 'SC-28',
  });
  // The overlap names two frameworks but only one gap matches the requirement.
  const linkages = detectFrameworkLinkages(
    results([nist], [
      {
        requirement: 'Encryption at Rest',
        frameworks: ['NIST 800-171', 'ISO 27001'],
        sharedImplementation: 'Enable KMS encryption on the storage layer.',
      },
    ])
  );

  assert.equal(linkages.length, 0);
});

test('overlap requirement matching nothing yields no linkage (conservative, exact match)', () => {
  const nist = gap({ framework: 'NIST 800-171', dimension: 'Access Control', policyCitation: 'AC-2' });
  const iso = gap({ framework: 'ISO 27001', dimension: 'Access Control', policyCitation: 'A.9.2.1' });

  const linkages = detectFrameworkLinkages(
    results([nist, iso], [
      {
        // Does not equal either gap's dimension or citation -> no fuzzy sweep-in.
        requirement: 'Some Unrelated Requirement Phrase',
        frameworks: ['NIST 800-171', 'ISO 27001'],
        sharedImplementation: 'Unrelated shared implementation description.',
      },
    ])
  );

  assert.equal(linkages.length, 0);
});

// ---------------------------------------------------------------------------
// Normalization (consistent with task 3 / finding-id canonicalization)
// ---------------------------------------------------------------------------

test('whitespace-only differences in dimension/citation still group', () => {
  const a = gap({ framework: 'NIST 800-171', dimension: 'Access  Control', policyCitation: 'AC-2' });
  const b = gap({ framework: 'CMMC', dimension: ' Access Control ', policyCitation: 'AC-2' });

  const linkages = detectFrameworkLinkages(results([a, b]));

  assert.equal(linkages.length, 1);
  assert.equal(linkages[0].source, 'shared-finding');
  assert.equal(linkages[0].frameworks.length, 2);
});

test('CASE differences in the citation do NOT group (case is meaningful)', () => {
  const a = gap({ framework: 'NIST 800-171', dimension: 'Access Control', policyCitation: 'AC-2' });
  const b = gap({ framework: 'CMMC', dimension: 'Access Control', policyCitation: 'ac-2' });

  assert.equal(detectFrameworkLinkages(results([a, b])).length, 0);
});

// ---------------------------------------------------------------------------
// linkedFindingIds — the hook the UI uses to prompt "apply to the siblings too?"
// ---------------------------------------------------------------------------

test('linkedFindingIds returns the sibling ids for a linked finding', () => {
  const nist = gap({ framework: 'NIST 800-171' });
  const cmmc = gap({ framework: 'CMMC' });
  const r = results([nist, cmmc]);

  assert.deepEqual(linkedFindingIds(r, deriveFindingId(nist)), [
    deriveFindingId(cmmc),
  ]);
  assert.deepEqual(linkedFindingIds(r, deriveFindingId(cmmc)), [
    deriveFindingId(nist),
  ]);
});

test('linkedFindingIds returns [] for an unlinked finding', () => {
  const lonely = gap({ framework: 'NIST 800-171', policyCitation: 'AC-2' });
  const other = gap({ framework: 'CMMC', policyCitation: 'SC-7' });

  assert.deepEqual(linkedFindingIds(results([lonely, other]), deriveFindingId(lonely)), []);
});

test('linkedFindingIds returns [] for an unknown id', () => {
  const nist = gap({ framework: 'NIST 800-171' });
  const cmmc = gap({ framework: 'CMMC' });

  assert.deepEqual(
    linkedFindingIds(results([nist, cmmc]), 'not-a-real-finding-id'),
    []
  );
});

test('linkedFindingIds unions siblings across BOTH detection rules without duplicating', () => {
  // nist & cmmc share (dimension, citation) -> shared-finding link.
  // A frameworkOverlap also names both frameworks matching the same dimension,
  // so both rules link the same pair; the sibling list must be deduped.
  const nist = gap({ framework: 'NIST 800-171', dimension: 'Access Control', policyCitation: 'AC-2' });
  const cmmc = gap({ framework: 'CMMC', dimension: 'Access Control', policyCitation: 'AC-2' });
  const r = results([nist, cmmc], [
    {
      requirement: 'Access Control',
      frameworks: ['NIST 800-171', 'CMMC'],
      sharedImplementation: 'Central identity provider enforcing MFA everywhere.',
    },
  ]);

  // Two linkage groups exist (one per rule) but the sibling set is deduped.
  assert.equal(detectFrameworkLinkages(r).length, 2);
  assert.deepEqual(linkedFindingIds(r, deriveFindingId(nist)), [
    deriveFindingId(cmmc),
  ]);
});
