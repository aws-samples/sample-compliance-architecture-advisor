import type { GapFinding, StrengthFinding, AnalysisResult } from '../../../shared/src/types/evaluation';

export type ComplianceStatus = 'PASS' | 'PARTIAL' | 'FAIL';

export interface DomainFindings {
  domain: string;
  gaps: GapFinding[];
  strengths: StrengthFinding[];
  status: ComplianceStatus;
}

/**
 * Calculate a domain's status with PACE's canonical verdict rule.
 *
 * A high or critical finding is a hard stop only when it is explicitly
 * non-mitigatable. Severity alone must not turn a conditionally approved
 * service into a failed PDF report.
 */
export function calculateDomainStatus(gaps: GapFinding[]): ComplianceStatus {
  if (gaps.length === 0) return 'PASS';

  const hasHardStop = gaps.some(
    (gap) =>
      gap.isMitigatable === false &&
      (gap.severity === 'critical' || gap.severity === 'high'),
  );
  return hasHardStop ? 'FAIL' : 'PARTIAL';
}

/**
 * Calculate the overall status from the canonical per-domain results.
 * PASS maps to approved, PARTIAL to conditionally approved, and FAIL to not
 * approved. This is intentionally the same hard-stop rule as the framework
 * verdict matrix, expressed in the legacy PDF vocabulary.
 */
export function calculateOverallStatus(domains: DomainFindings[]): ComplianceStatus {
  const statuses = domains.map((domain) => domain.status);

  if (statuses.includes('FAIL')) return 'FAIL';
  if (statuses.includes('PARTIAL')) return 'PARTIAL';
  return 'PASS';
}

/** Human-readable form of the canonical three-level verdict. */
export function complianceStatusLabel(status: ComplianceStatus): string {
  switch (status) {
    case 'PASS':
      return 'APPROVED';
    case 'PARTIAL':
      return 'CONDITIONALLY APPROVED';
    case 'FAIL':
      return 'NOT APPROVED';
  }
}

/**
 * Group findings by domain (dimension field) with status calculation
 * Returns domains sorted by status priority (FAIL first, then PARTIAL, then PASS)
 */
export function groupByDomain(analysisResult: AnalysisResult): DomainFindings[] {
  // Get unique domains from both gaps and strengths, handling missing dimension field
  const domainSet = new Set<string>([
    ...analysisResult.gaps.map(g => g.dimension || 'Uncategorized'),
    ...analysisResult.strengths.map(s => s.dimension || 'Uncategorized'),
  ]);

  return Array.from(domainSet).map(domain => {
    const domainGaps = analysisResult.gaps.filter(g => (g.dimension || 'Uncategorized') === domain);
    const domainStrengths = analysisResult.strengths.filter(s => (s.dimension || 'Uncategorized') === domain);

    return {
      domain,
      gaps: domainGaps,
      strengths: domainStrengths,
      status: calculateDomainStatus(domainGaps),
    };
  }).sort((a, b) => {
    // Sort: FAIL first, then PARTIAL, then PASS
    const statusOrder = { FAIL: 0, PARTIAL: 1, PASS: 2 };
    return statusOrder[a.status] - statusOrder[b.status];
  });
}
