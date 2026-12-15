import React from 'react';
import { Document, Page, View, Text, StyleSheet } from '@react-pdf/renderer';
import type { AnalysisResult } from '../../../../shared/src/types/evaluation';
import {
  complianceStatusLabel,
  groupByDomain,
  calculateOverallStatus,
} from '@/lib/compliance-status';

interface CompliancePDFProps {
  serviceName: string;
  evaluationDate: string;
  analysisResult: AnalysisResult;
}

const styles = StyleSheet.create({
  page: {
    flexDirection: 'column',
    backgroundColor: '#ffffff',
    padding: 40,
  },
  coverPage: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  coverTitle: {
    fontSize: 32,
    fontWeight: 'bold',
    marginBottom: 30,
    color: '#1a1a1a',
    textAlign: 'center',
  },
  coverServiceName: {
    fontSize: 20,
    marginBottom: 20,
    color: '#374151',
    textAlign: 'center',
  },
  coverMeta: {
    fontSize: 14,
    marginBottom: 10,
    color: '#6b7280',
    textAlign: 'center',
  },
  coverFooter: {
    position: 'absolute',
    bottom: 40,
    fontSize: 12,
    color: '#9ca3af',
    textAlign: 'center',
  },
  header: {
    fontSize: 24,
    fontWeight: 'bold',
    marginBottom: 20,
    color: '#1a1a1a',
  },
  subheader: {
    fontSize: 16,
    fontWeight: 'bold',
    marginBottom: 10,
    color: '#333333',
  },
  text: {
    fontSize: 11,
    lineHeight: 1.6,
    color: '#374151',
  },
  metricLabel: {
    fontSize: 10,
    color: '#6b7280',
    marginBottom: 2,
  },
  metricValue: {
    fontSize: 14,
    fontWeight: 'bold',
    color: '#1a1a1a',
    marginBottom: 15,
  },
  metricsRow: {
    flexDirection: 'row',
    marginBottom: 20,
    gap: 20,
  },
  metricBox: {
    flex: 1,
  },
  gapItem: {
    marginBottom: 8,
    paddingLeft: 12,
  },
  strengthItem: {
    marginBottom: 8,
    paddingLeft: 12,
  },
  severityCritical: {
    color: '#dc2626',
    fontWeight: 'bold',
  },
  severityHigh: {
    color: '#ea580c',
    fontWeight: 'bold',
  },
  severityMedium: {
    color: '#d97706',
  },
  severityLow: {
    color: '#65a30d',
  },
  sectionDivider: {
    borderBottomWidth: 1,
    borderBottomColor: '#e5e7eb',
    marginVertical: 15,
  },
  statusPass: {
    color: '#16a34a',
    fontWeight: 'bold',
  },
  statusPartial: {
    color: '#d97706',
    fontWeight: 'bold',
  },
  statusFail: {
    color: '#dc2626',
    fontWeight: 'bold',
  },
  footer: {
    position: 'absolute',
    bottom: 20,
    left: 40,
    right: 40,
    fontSize: 9,
    color: '#9ca3af',
    textAlign: 'center',
  },
  policyCitation: {
    fontSize: 10,
    color: '#6b7280',
    marginTop: 2,
    paddingLeft: 12,
  },
  subsectionTitle: {
    fontSize: 13,
    fontWeight: 'bold',
    marginTop: 15,
    marginBottom: 8,
    color: '#1a1a1a',
  },
  costItem: {
    marginBottom: 10,
    paddingLeft: 12,
  },
  remediationStep: {
    marginBottom: 12,
    paddingLeft: 12,
  },
  priorityImmediate: {
    color: '#dc2626',
    fontWeight: 'bold',
  },
  priorityShortTerm: {
    color: '#d97706',
    fontWeight: 'bold',
  },
  priorityLongTerm: {
    color: '#16a34a',
    fontWeight: 'bold',
  },
});

export const CompliancePDF: React.FC<CompliancePDFProps> = ({
  serviceName,
  evaluationDate,
  analysisResult
}) => {
  const domains = groupByDomain(analysisResult);
  const overallStatus = calculateOverallStatus(domains);

  // Format evaluation date for display
  const formattedDate = new Date(evaluationDate).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  // Get priority risks for the executive summary. Severity remains useful for
  // prioritization even when the canonical compliance verdict is conditional.
  const criticalRisks = analysisResult.gaps
    .filter(gap => gap.severity === 'critical' || gap.severity === 'high')
    .slice(0, 3);

  // Count passing domains
  const passingDomains = domains.filter(d => d.status === 'PASS').length;

  // Get status style
  const getStatusStyle = (status: string) => {
    if (status === 'PASS') return styles.statusPass;
    if (status === 'PARTIAL') return styles.statusPartial;
    return styles.statusFail;
  };

  // Get severity style
  const getSeverityStyle = (severity: string) => {
    if (severity === 'critical') return styles.severityCritical;
    if (severity === 'high') return styles.severityHigh;
    if (severity === 'medium') return styles.severityMedium;
    return styles.severityLow;
  };

  // Get priority style
  const getPriorityStyle = (priority: string) => {
    if (priority === 'immediate') return styles.priorityImmediate;
    if (priority === 'short-term') return styles.priorityShortTerm;
    return styles.priorityLongTerm;
  };

  return (
    <Document
      title={`${serviceName} - PACE Compliance Analysis`}
      author="PACE - Policy & Compliance Evaluator"
      subject="AWS Service Compliance Report"
    >
      {/* Cover Page */}
      <Page size="A4" style={styles.page}>
        <View style={styles.coverPage}>
          <Text style={styles.coverTitle}>PACE Compliance Analysis Report</Text>
          <Text style={styles.coverServiceName}>{serviceName}</Text>
          <Text style={styles.coverMeta}>Evaluation Date: {formattedDate}</Text>
          <Text style={[styles.coverMeta, getStatusStyle(overallStatus)]}>
            Overall Compliance Verdict: {complianceStatusLabel(overallStatus)}
          </Text>
        </View>
        <Text style={styles.coverFooter}>
          Generated by PACE - Policy & Compliance Evaluator
        </Text>
        <Text
          style={styles.footer}
          render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages} | AI-generated, review before use`}
          fixed
        />
      </Page>

      {/* Executive Summary Page */}
      <Page size="A4" style={styles.page} wrap>
        <Text style={styles.header}>Executive Summary</Text>

        {/* Metrics Section */}
        <View style={styles.metricsRow}>
          <View style={styles.metricBox}>
            <Text style={styles.metricLabel}>Total Gaps</Text>
            <Text style={[styles.metricValue, { color: '#dc2626' }]}>
              {analysisResult.gaps.length}
            </Text>
          </View>
          <View style={styles.metricBox}>
            <Text style={styles.metricLabel}>Total Strengths</Text>
            <Text style={[styles.metricValue, { color: '#16a34a' }]}>
              {analysisResult.strengths.length}
            </Text>
          </View>
        </View>

        <View style={styles.metricsRow}>
          <View style={styles.metricBox}>
            <Text style={styles.metricLabel}>Domains Passing</Text>
            <Text style={[styles.metricValue, { color: '#2563eb' }]}>
              {passingDomains} of {domains.length}
            </Text>
          </View>
          <View style={styles.metricBox}>
            <Text style={styles.metricLabel}>Cost to Remediate</Text>
            <Text style={styles.metricValue}>
              {analysisResult.roiAnalysis.remediationCost}
            </Text>
          </View>
        </View>

        <View style={styles.sectionDivider} />

        {/* ROI Summary */}
        <Text style={styles.subheader}>ROI Summary</Text>
        <View style={{ marginBottom: 15 }}>
          <Text style={styles.text}>
            • Remediation Cost: {analysisResult.roiAnalysis.remediationCost}
          </Text>
          <Text style={styles.text}>
            • Risk Reduction: {analysisResult.roiAnalysis.riskReduction}
          </Text>
          <Text style={styles.text}>
            • Productivity Gains: {analysisResult.roiAnalysis.productivityGains}
          </Text>
          <Text style={styles.text}>
            • Time to Value: {analysisResult.roiAnalysis.timeToValue}
          </Text>
        </View>

        <View style={styles.sectionDivider} />

        {/* Priority risks */}
        <Text style={styles.subheader}>Top Critical and High-Priority Risks</Text>
        {criticalRisks.length > 0 ? (
          criticalRisks.map((risk, idx) => (
            <View key={idx} style={styles.gapItem}>
              <Text style={styles.text}>
                {idx + 1}. {risk.finding}
              </Text>
              <Text style={[styles.policyCitation, getSeverityStyle(risk.severity)]}>
                Severity: {risk.severity.toUpperCase()} | Domain: {risk.dimension}
              </Text>
              <Text style={styles.policyCitation}>
                Policy Citation: {risk.policyCitation}
              </Text>
            </View>
          ))
        ) : (
          <Text style={styles.text}>No critical risks identified.</Text>
        )}

        <Text
          style={styles.footer}
          render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages} | AI-generated, review before use`}
          fixed
        />
      </Page>

      {/* Domain Detail Pages */}
      {domains.map((domain) => (
        <Page key={domain.domain} size="A4" style={styles.page} wrap>
          <Text style={styles.header}>{domain.domain}</Text>
          <Text style={[styles.subheader, getStatusStyle(domain.status)]}>
            Finding Status: {domain.status}
          </Text>

          <View style={styles.sectionDivider} />

          {/* Gaps */}
          {domain.gaps.length > 0 && (
            <View style={{ marginBottom: 20 }}>
              <Text style={styles.subsectionTitle}>
                Gaps ({domain.gaps.length})
              </Text>
              {domain.gaps.map((gap, idx) => (
                <View key={idx} style={styles.gapItem}>
                  <Text style={styles.text}>
                    • {gap.finding} <Text style={getSeverityStyle(gap.severity)}>
                      ({gap.severity})
                    </Text>
                  </Text>
                  <Text style={styles.policyCitation}>
                    {gap.policyCitation}
                  </Text>
                </View>
              ))}
            </View>
          )}

          {/* Strengths */}
          {domain.strengths.length > 0 && (
            <View>
              <Text style={styles.subsectionTitle}>
                Strengths ({domain.strengths.length})
              </Text>
              {domain.strengths.map((strength, idx) => (
                <View key={idx} style={styles.strengthItem}>
                  <Text style={styles.text}>• {strength.finding}</Text>
                  <Text style={styles.policyCitation}>
                    {strength.policyCitation}
                  </Text>
                </View>
              ))}
            </View>
          )}

          <Text
            style={styles.footer}
            render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages} | AI-generated, review before use`}
            fixed
          />
        </Page>
      ))}

      {/* Cost & ROI Page */}
      <Page size="A4" style={styles.page} wrap>
        <Text style={styles.header}>Cost Optimization Recommendations</Text>

        {analysisResult.costOptimizations.length > 0 ? (
          analysisResult.costOptimizations.map((cost, idx) => (
            <View key={idx} style={styles.costItem}>
              <Text style={styles.text}>• {cost.recommendation}</Text>
              <Text style={styles.policyCitation}>
                Estimated Savings: {cost.estimatedSavings} | Complexity: {cost.implementationComplexity}
              </Text>
            </View>
          ))
        ) : (
          <Text style={styles.text}>No cost optimization recommendations identified.</Text>
        )}

        <View style={styles.sectionDivider} />

        <Text style={styles.header}>Framework Overlap Analysis</Text>

        {analysisResult.frameworkOverlap.length > 0 ? (
          analysisResult.frameworkOverlap.map((overlap, idx) => (
            <View key={idx} style={styles.costItem}>
              <Text style={styles.text}>
                • {overlap.requirement}
              </Text>
              <Text style={styles.policyCitation}>
                Frameworks: {overlap.frameworks.join(', ')}
              </Text>
              <Text style={styles.policyCitation}>
                Shared Implementation: {overlap.sharedImplementation}
              </Text>
            </View>
          ))
        ) : (
          <Text style={styles.text}>No framework overlap identified.</Text>
        )}

        <Text
          style={styles.footer}
          render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages} | AI-generated, review before use`}
          fixed
        />
      </Page>

      {/* Remediation Plan Page */}
      <Page size="A4" style={styles.page} wrap>
        <Text style={styles.header}>Remediation Plan</Text>
        <Text style={styles.policyCitation}>AI-generated, not reviewed. Review before use.</Text>

        {/* Group by priority */}
        {['immediate', 'short-term', 'long-term'].map((priority) => {
          const steps = analysisResult.remediationSteps
            .filter(step => step.priority === priority)
            .sort((a, b) => a.step - b.step);

          if (steps.length === 0) return null;

          return (
            <View key={priority} style={{ marginBottom: 20 }}>
              <Text style={[styles.subheader, getPriorityStyle(priority)]}>
                {priority.charAt(0).toUpperCase() + priority.slice(1).replace('-', ' ')} Priority
              </Text>
              {steps.map((step) => (
                <View key={step.step} style={styles.remediationStep}>
                  <Text style={styles.text}>
                    Step {step.step}: {step.action}
                  </Text>
                  <Text style={styles.policyCitation}>
                    Estimated Effort: {step.estimatedEffort}
                  </Text>
                </View>
              ))}
            </View>
          );
        })}

        {analysisResult.remediationSteps.length === 0 && (
          <Text style={styles.text}>No remediation steps required.</Text>
        )}

        <Text
          style={styles.footer}
          render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages} | AI-generated, review before use`}
          fixed
        />
      </Page>
    </Document>
  );
};
