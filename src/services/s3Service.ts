import crypto from 'crypto';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  CopyObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * Generic S3-backed file storage. The bucket is expected to stay fully
 * private (Block Public Access ON) — every read and write goes through a
 * short-lived presigned URL minted here, never a public bucket policy.
 *
 * Credentials: picked up by the SDK's default provider chain, which already
 * reads AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_REGION from the
 * environment (same pattern as MONGO_URI/JWT_SECRET elsewhere in this repo).
 * If this backend later runs on AWS compute (EC2/ECS/Elastic Beanstalk) with
 * an instance/task role, the same chain picks that up automatically — no
 * code change needed here, just remove the static keys from .env.
 */

// Deliberately NOT read into module-level constants: dotenv.config() in
// index.ts runs after this module's imports are resolved (it's called later
// in that file, once all routes have been required), so a top-level
// `const REGION = process.env.AWS_REGION` would permanently capture
// `undefined` regardless of what .env actually has. Reading inside a
// function means these always see the real environment by the time a
// request actually comes in.
function getRegion(): string | undefined {
  return process.env.AWS_REGION;
}

export function getBucketName(): string {
  const bucket = process.env.AWS_S3_BUCKET;
  if (!bucket) throw new Error('AWS_S3_BUCKET is not defined in environment variables');
  return bucket;
}

let client: S3Client | null = null;
let clientRegion: string | undefined;

/**
 * Lazy singleton — avoids constructing the SDK client if S3 is never used,
 * and rebuilds it if the region ever changes, rather than silently keeping
 * a stale client around.
 */
function getClient(): S3Client {
  const region = getRegion();
  if (!region) throw new Error('AWS_REGION is not defined in environment variables');
  if (!client || clientRegion !== region) {
    client = new S3Client({
      region,
      requestChecksumCalculation: 'WHEN_REQUIRED', 
    });
    clientRegion = region;
  }
  return client;
}

/** Lowercase, strip anything that isn't alnum/dot/dash, collapse repeats — keeps the original name legible in the key without risking weird S3/URL characters. */
function slugifyFileName(name: string): string {
  const trimmed = String(name || 'file').trim();
  const dot = trimmed.lastIndexOf('.');
  const base = dot > 0 ? trimmed.slice(0, dot) : trimmed;
  const ext = dot > 0 ? trimmed.slice(dot + 1) : '';
  const slugBase = base
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80) || 'file';
  const slugExt = ext.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10);
  return slugExt ? `${slugBase}.${slugExt}` : slugBase;
}

// The bucket (cubigent-s3) is shared infrastructure across products in this
// AWS account — KeywordsFly CRM is one of them, not the only one. Every key
// this service writes is namespaced under this app's own top-level prefix so
// its objects can never collide (or be confused) with another product's
// (e.g. a separate "cubigent" app writing to the same bucket). Hardcoded
// rather than env-driven: it's this codebase's own identity, not something
// that should vary by environment (dev/staging/prod all still write under
// "keywordsfly").
const APP_NAMESPACE = 'keywordsfly';

/**
 * Builds the S3 object key for an upload:
 *   {appNamespace}/{workspaceId}/{module}/{entityId|_}/{uuid}-{slugified-original-name}
 * The app namespace keeps this product's files segregated from any other
 * product sharing the same bucket; within that, every tenant's files are
 * further path-segregated, name collisions are avoided, and the original
 * filename stays recognizable for downloads.
 */
export function buildObjectKey(opts: {
  workspaceId: string;
  module: string;
  entityId?: string | null;
  fileName: string;
}): string {
  const { workspaceId, module, entityId, fileName } = opts;
  const safeName = slugifyFileName(fileName);
  const uid = crypto.randomUUID();
  const segment = entityId ? String(entityId) : '_';
  return `${APP_NAMESPACE}/${workspaceId}/${module}/${segment}/${uid}-${safeName}`;
}

const DEFAULT_UPLOAD_URL_TTL_SECONDS = 5 * 60; // 5 minutes to complete the PUT
const DEFAULT_DOWNLOAD_URL_TTL_SECONDS = 10 * 60; // 10 minutes to use the GET

/** Presigned PUT URL — the client uploads the file bytes straight to S3, Express never sees the body. */
export async function getPresignedUploadUrl(opts: {
  key: string;
  contentType: string;
  expiresInSeconds?: number;
}): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: getBucketName(),
    Key: opts.key,
    ContentType: opts.contentType,
  });
  return getSignedUrl(getClient(), command, {
    expiresIn: opts.expiresInSeconds ?? DEFAULT_UPLOAD_URL_TTL_SECONDS,
  });
}

/** Presigned GET URL for a confirmed object. Optionally forces a download filename via Content-Disposition. */
export async function getPresignedDownloadUrl(opts: {
  key: string;
  downloadFileName?: string;
  previewMimeType?: string;
  expiresInSeconds?: number;
}): Promise<string> {
  const command = new GetObjectCommand({
    Bucket: getBucketName(),
    Key: opts.key,
    ResponseContentType: opts.previewMimeType,
    ResponseContentDisposition: opts.previewMimeType
      ? "inline"
      : opts.downloadFileName
        ? `attachment; filename="${opts.downloadFileName.replace(/"/g, '')}"`
        : undefined,
  });
  return getSignedUrl(getClient(), command, {
    expiresIn: opts.expiresInSeconds ?? DEFAULT_DOWNLOAD_URL_TTL_SECONDS,
  });
}

/**
 * Confirms an object actually landed in S3 (never trust what the client
 * claimed it uploaded) and returns its real size/content-type. Returns null
 * if the object doesn't exist yet.
 */
export async function headObject(key: string): Promise<{ sizeBytes: number; contentType?: string; etag?: string } | null> {
  try {
    const result = await getClient().send(
      new HeadObjectCommand({ Bucket: getBucketName(), Key: key })
    );
    return {
      sizeBytes: result.ContentLength ?? 0,
      contentType: result.ContentType,
      etag: result.ETag,
    };
  } catch (err: any) {
    if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

export async function deleteObject(key: string): Promise<void> {
  await getClient().send(new DeleteObjectCommand({ Bucket: getBucketName(), Key: key }));
}

/**
 * Server-side upload of bytes we generated ourselves (e.g. SaaS invoice PDFs).
 * Same private bucket and namespacing as user uploads; never public.
 */
export async function putObject(opts: { key: string; body: Buffer; contentType: string }): Promise<void> {
  await getClient().send(new PutObjectCommand({
    Bucket: getBucketName(),
    Key: opts.key,
    Body: opts.body,
    ContentType: opts.contentType,
    ServerSideEncryption: 'AES256',
  }));
}

/** Whole object as bytes — for small files we serve through the API ourselves (e.g. a stored invoice PDF). */
export async function getObjectBytes(key: string): Promise<Buffer> {
  const object = await getClient().send(new GetObjectCommand({ Bucket: getBucketName(), Key: key }));
  if (!object.Body) throw new Error('Stored file is empty.');
  return Buffer.from(await object.Body.transformToByteArray());
}

/** True when the S3 env vars are present (lets callers degrade gracefully in dev). */
export function s3Configured(): boolean {
  return !!process.env.AWS_REGION && !!process.env.AWS_S3_BUCKET;
}

/** Header-only check for protected contract uploads; not an antivirus verdict. */
export async function readObjectHeader(key: string, etag?: string): Promise<Buffer> {
  const object = await getClient().send(new GetObjectCommand({Bucket:getBucketName(),Key:key,Range:'bytes=0-8191',IfMatch:etag}));
  if(!object.Body)throw new Error('Stored file is empty.');
  return Buffer.from(await object.Body.transformToByteArray());
}

/** Seal confirmed bytes under a key which has never had a client PUT URL. */
export async function sealContractObject(key: string, etag?: string): Promise<string> {
  const sealedKey = `${key}.sealed-${crypto.randomUUID()}`;
  await getClient().send(new CopyObjectCommand({Bucket:getBucketName(),Key:sealedKey,
    CopySource:`${getBucketName()}/${encodeURIComponent(key).replace(/%2F/g,'/')}`,
    CopySourceIfMatch:etag,ServerSideEncryption:'AES256'}));
  return sealedKey;
}

/** Brand uploads use a pre-recorded destination, enabling crash-safe reconciliation. */
export async function sealBrandAssetObject(source: string, destination: string, etag: string): Promise<void> {
  await getClient().send(new CopyObjectCommand({Bucket:getBucketName(),Key:destination,
    CopySource:`${getBucketName()}/${encodeURIComponent(source).replace(/%2F/g,'/')}`,
    CopySourceIfMatch:etag,ServerSideEncryption:'AES256'}));
}
export async function getBrandAssetReadUrl(key: string, name: string, mime: string, preview: boolean): Promise<string> {
  const safe = name.replace(/[\x00-\x1f\x7f"\\/]/g, '_');
  const fallback = safe.replace(/[^\x20-\x7e]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16));
  const allowed = ['image/png','image/jpeg','image/webp','application/pdf'];
  if (preview && !allowed.includes(mime)) throw new Error('Unsupported preview.');
  return getSignedUrl(getClient(), new GetObjectCommand({Bucket:getBucketName(),Key:key,
    ResponseContentType:preview?mime:'application/octet-stream',
    ResponseContentDisposition:`${preview?'inline':'attachment'}; filename="${fallback}"; filename*=UTF-8''${encoded}`,
  }), {expiresIn:300});
}
