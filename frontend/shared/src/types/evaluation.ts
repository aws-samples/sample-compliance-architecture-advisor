/**
 * Evaluation and analysis result types
 */

/**
 * Assessment-phase status. After the assess/remediate split a finished
 * assessment lands in `pending_review` (NOT `complete`): the findings are
 * produced but await human adjudication before they publish. `complete` is
 * retained for back-compat with rows written before that change.
 */
export type EvaluationStatus =
  | 'pending'
  | 'processing'
  | 'pending_review'
  | 'complete'
  | 'failed';

/**
 * Where the evaluation sits in the human-review lifecycle (the review layer's
 * separate axis from assessment `status`). Mirrors the backend `ReviewStatus`
 * vocabulary (`backend/pace/src/lib/dynamo-client.ts`).
 */
export type ReviewStatus =
  | 'pending_review'
  | 'in_review'
  | 'rejected'
  | 'published';

export interface EvaluationMetadata {
  id: string;
  userId: string;
  serviceName: string;
  status: EvaluationStatus;
  /**
   * Human-review lifecycle state, projected by the review layer. Optional so
   * older records (and list projections that do not yet carry it) are simply
   * not surfaced in the "Pending Review" section rather than mistyped.
   */
  reviewStatus?: ReviewStatus;
  currentStage?: string;
  policyIds: string[];
  createdAt: string;
  completedAt?: string;
  qualityWarning?: string;
  complianceVerdict?: 'PASS' | 'PARTIAL' | 'FAIL';
  gapCount?: number;
  strengthCount?: number;
  criticalCount?: number;
}

export interface GapRemediation {
  type: 'SCP' | 'IAM' | 'CloudFormation' | 'Config Rule' | 'Runtime' | 'Other';
  summary: string;
  code: string;
}

export interface GapFinding {
  dimension: string;
  finding: string;
  policyCitation: string;
  framework?: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  isMitigatable?: boolean;
  hardStopReason?: string;
  remediation?: GapRemediation;
}

export interface StrengthFinding {
  dimension: string;
  finding: string;
  policyCitation: string;
  framework?: string;
}

export interface FrameworkVerdict {
  framework: string;
  verdict: 'approved' | 'conditionally_approved' | 'not_approved';
  gapCount: number;
  mitigatableCount: number;
  hardStopCount: number;
  summary: string;
}

export interface CostOptimization {
  recommendation: string;
  estimatedSavings: string;
  implementationComplexity: 'low' | 'medium' | 'high';
}

export interface ROIAnalysis {
  remediationCost: string;
  riskReduction: string;
  productivityGains: string;
  timeToValue: string;
}

export interface FrameworkOverlap {
  requirement: string;
  frameworks: string[];
  sharedImplementation: string;
}

export interface RemediationStep {
  step: number;
  action: string;
  priority: 'immediate' | 'short-term' | 'long-term';
  estimatedEffort: string;
}

export interface AnalysisResult {
  frameworkVerdicts?: FrameworkVerdict[];
  gaps: GapFinding[];
  strengths: StrengthFinding[];
  costOptimizations: CostOptimization[];
  roiAnalysis: ROIAnalysis;
  frameworkOverlap: FrameworkOverlap[];
  remediationSteps: RemediationStep[];
}

export interface EvaluationDetailResponse {
  evaluation: EvaluationMetadata;
  results?: AnalysisResult;
}

export interface EvaluationListResponse {
  evaluations: EvaluationMetadata[];
}

export interface EvaluationStatusResponse {
  status: EvaluationMetadata['status'];
  currentStage?: string;
  progress?: number;
}
