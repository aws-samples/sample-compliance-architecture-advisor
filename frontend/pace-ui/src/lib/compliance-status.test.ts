import { describe, expect, it } from 'vitest';
import {
  calculateDomainStatus,
  calculateOverallStatus,
  complianceStatusLabel,
  groupByDomain,
} from './compliance-status';
import type { AnalysisResult, GapFinding } from '../../../shared/src/types/evaluation';

function gap(overrides: Partial<GapFinding> = {}): GapFinding {
  return {
    dimension: 'Encryption',
    finding: 'The bucket does not enforce the required encryption control.',
    policyCitation: 'NIST 800-171 3.13.10',
    framework: 'NIST 800-171',
    severity: 'high',
    isMitigatable: true,
    ...overrides,
  };
}

function result(gaps: GapFinding[]): AnalysisResult {
  return {
    gaps,
    strengths: [],
    costOptimizations: [],
    roiAnalysis: {
      remediationCost: '',
      riskReduction: '',
      productivityGains: '',
      timeToValue: '',
    },
    frameworkOverlap: [],
    remediationSteps: [],
  };
}

describe('canonical PDF compliance status', () => {
  it('keeps mitigatable high and critical findings conditionally approved', () => {
    const analysis = result([
      gap({ severity: 'high', isMitigatable: true }),
      gap({
        dimension: 'Logging',
        policyCitation: 'NIST 800-171 3.3.1',
        severity: 'critical',
        isMitigatable: true,
      }),
    ]);

    const domains = groupByDomain(analysis);
    expect(domains.map((domain) => domain.status)).toEqual(['PARTIAL', 'PARTIAL']);
    expect(calculateOverallStatus(domains)).toBe('PARTIAL');
    expect(complianceStatusLabel('PARTIAL')).toBe('CONDITIONALLY APPROVED');
  });

  it('marks only a non-mitigatable high or critical finding as not approved', () => {
    expect(
      calculateDomainStatus([gap({ severity: 'high', isMitigatable: false })]),
    ).toBe('FAIL');
    expect(
      calculateDomainStatus([gap({ severity: 'critical', isMitigatable: false })]),
    ).toBe('FAIL');
    expect(complianceStatusLabel('FAIL')).toBe('NOT APPROVED');
  });

  it('marks an empty domain approved', () => {
    expect(calculateDomainStatus([])).toBe('PASS');
    expect(complianceStatusLabel('PASS')).toBe('APPROVED');
  });
});
