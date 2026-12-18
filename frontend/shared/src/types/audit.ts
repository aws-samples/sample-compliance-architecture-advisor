/**
 * Audit trail entry types
 */

export interface AuditEntry {
  id: string;
  userId: string;
  action: 'evaluation_started' | 'evaluation_completed' | 'policy_uploaded' | 'policy_deleted' | 'comparison_run';
  serviceName?: string;
  evaluationId?: string;
  timestamp: string;
  policyDocumentsUsed?: string[];
  resultSummary?: string;
}

export interface AuditListResponse {
  entries: AuditEntry[];
}
