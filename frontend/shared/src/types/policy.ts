/**
 * Policy document metadata types
 */

export interface PolicyMetadata {
  id: string;
  name: string;
  s3Key: string;
  frameworkType: string;
  version: string;
  tags: string[];
  uploadedBy: string;
  uploadDate: string;
  updatedAt: string;
  fileSize: number;
}

export interface PolicyListResponse {
  policies: PolicyMetadata[];
}
