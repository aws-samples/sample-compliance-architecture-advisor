/**
 * Shared TypeScript types for PACE application
 */

// Re-export framework types
export * from './framework.js';

// Re-export evaluation types
export * from './evaluation.js';

// Re-export policy types
export * from './policy.js';

// Re-export audit types
export * from './audit.js';

// Re-export review & adjudication types
export * from './review.js';

/**
 * Health check response
 */
export interface HealthResponse {
  status: string;
  timestamp: string;
  version: string;
  region?: string;
}
