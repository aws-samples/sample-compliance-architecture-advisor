import { randomUUID } from 'node:crypto';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Logger } from '@aws-lambda-powertools/logger';
import { FAST_CLIENT_CONFIG } from './aws-client-config.js';

const logger = new Logger({ serviceName: 's3-presigner' });

// Initialize S3 client at module level. Only reached from the 10s
// PresignedUrlFn, so it takes the fast preset (#96).
const s3Client = new S3Client({
  region: process.env.AWS_REGION,
  ...FAST_CLIENT_CONFIG,
});

// Validate environment variable at module load time
const bucketName = process.env.DOCUMENTS_BUCKET;
if (!bucketName) {
  throw new Error('DOCUMENTS_BUCKET environment variable not set - Lambda misconfigured');
}

export interface PresignedUploadResult {
  presignedUrl: string;
  s3Key: string;
}

/**
 * Generate presigned S3 PUT URL for browser-direct uploads
 * @param userId User ID from JWT claims
 * @param filename Original filename
 * @param contentType MIME type (validated as markdown)
 * @returns Presigned URL and S3 key
 */
export async function generatePresignedUploadUrl(
  userId: string,
  filename: string,
  contentType: string
): Promise<PresignedUploadResult> {
  // Never interpolate a caller-supplied filename into an object key. The
  // server chooses a UUID and a MIME-derived extension; the JWT subject is
  // clamped to a single safe path segment.
  const safeUserId = userId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
  const extension = contentType === 'text/markdown' ? 'md' : 'txt';
  const s3Key = `policies/user-uploaded/${safeUserId}/${randomUUID()}.${extension}`;

  logger.info('Generating presigned URL', { userId, filename, s3Key, contentType });

  try {
    const command = new PutObjectCommand({
      Bucket: bucketName,
      Key: s3Key,
      ContentType: contentType,
    });

    // Generate presigned URL with 15-minute expiry
    // signableHeaders ensures client must provide matching Content-Type
    const presignedUrl = await getSignedUrl(s3Client, command, {
      expiresIn: 900, // 15 minutes
      signableHeaders: new Set(['content-type']),
    });

    logger.info('Presigned URL generated successfully', { s3Key, expiresIn: 900 });

    return {
      presignedUrl,
      s3Key,
    };
  } catch (error) {
    logger.error('Error generating presigned URL', { error, userId, filename });
    throw error;
  }
}
