/** Cloudflare R2 (S3 API): check a file is there, store one Cadence sends, and the public URL Instagram fetches. */
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { config } from './config.js';

let s3;
function client() {
  s3 ??= new S3Client({
    region: 'auto',
    endpoint: config.r2.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: config.r2.accessKeyId, secretAccessKey: config.r2.secretAccessKey },
  });
  return s3;
}

/** Keys known to be in the bucket (they are immutable, so a hit never goes stale). */
const present = new Set();

export async function exists(key) {
  if (present.has(key)) return true;
  try {
    await client().send(new HeadObjectCommand({ Bucket: config.r2.bucket, Key: key }));
    present.add(key);
    return true;
  } catch (e) {
    if (e?.$metadata?.httpStatusCode === 404 || e?.name === 'NotFound') return false;
    throw e;
  }
}

export async function put(key, body, contentType) {
  await client().send(
    new PutObjectCommand({ Bucket: config.r2.bucket, Key: key, Body: body, ContentType: contentType, CacheControl: 'public, max-age=31536000, immutable' }),
  );
  present.add(key);
}

export const publicUrl = (key) => `${config.r2.publicBaseUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
