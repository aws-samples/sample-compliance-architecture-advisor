/**
 * Framework metadata types
 */

export interface FrameworkMetadata {
  id: string;
  name: string;
  version: string;
  description: string;
  controlCount: number;
  s3Key: string;
  families: string[];
  createdAt: string;
  updatedAt: string;
}

export interface FrameworkListResponse {
  frameworks: FrameworkMetadata[];
}

export interface FrameworkDetailResponse {
  framework: FrameworkMetadata;
  contentUrl?: string;
}
