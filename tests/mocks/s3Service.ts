/**
 * In-memory stand-in for src/services/s3Service.ts. Keeps a fake "bucket" so
 * the upload → confirm → download → delete flow can be exercised end to end.
 * Tests simulate the browser's direct PUT to S3 with `putFakeObject(key, …)`.
 */
type FakeObject = { sizeBytes: number; contentType?: string; etag: string; body: Buffer };
const bucket = new Map<string, FakeObject>();
let etagSeq = 0;

export const getBucketName = jest.fn(() => 'test-bucket');

export const buildObjectKey = jest.fn(
  (opts: { workspaceId: string; module: string; entityId?: string | null; fileName: string }) => {
    const segment = opts.entityId ? String(opts.entityId) : '_';
    const rand = Math.random().toString(36).slice(2, 10);
    return `keywordsfly/${opts.workspaceId}/${opts.module}/${segment}/${rand}-${opts.fileName}`;
  },
);

export const getPresignedUploadUrl = jest.fn(
  async (opts: { key: string }) => `https://s3.test.local/test-bucket/${opts.key}?X-Amz-Signature=put`,
);

export const getPresignedDownloadUrl = jest.fn(
  async (opts: { key: string }) => `https://s3.test.local/test-bucket/${opts.key}?X-Amz-Signature=get`,
);

export const headObject = jest.fn(async (key: string) => {
  const o = bucket.get(key);
  return o ? { sizeBytes: o.sizeBytes, contentType: o.contentType, etag: o.etag } : null;
});

export const readObjectHeader = jest.fn(async (key: string) => {
  const o = bucket.get(key);
  if (!o) throw new Error('NoSuchKey');
  return o.body.subarray(0, 8192);
});

export const putObject = jest.fn(async (opts: { key: string; body: Buffer; contentType: string }) => {
  bucket.set(opts.key, { sizeBytes: opts.body.length, contentType: opts.contentType, etag: `"etag-${++etagSeq}"`, body: opts.body });
});

export const sealContractObject = jest.fn(async (key: string) => {
  const o = bucket.get(key);
  if (!o) throw new Error('NoSuchKey');
  const sealed = `${key}.sealed-${++etagSeq}`;
  bucket.set(sealed, { ...o });
  return sealed;
});

export const sealBrandAssetObject = jest.fn(async (source: string, destination: string) => {
  const o = bucket.get(source);
  if (!o) throw new Error('NoSuchKey');
  bucket.set(destination, { ...o });
});

export const getBrandAssetReadUrl = jest.fn(
  async (key: string, _name: string, _mime: string, preview: boolean) =>
    `https://s3.test.local/test-bucket/${key}?disposition=${preview ? 'inline' : 'attachment'}`,
);

export const s3Configured = jest.fn(() => true);

/** Inspect a stored fake object (tests). */
export function getFakeObject(key: string): FakeObject | undefined {
  return bucket.get(key);
}

export const deleteObject = jest.fn(async (key: string) => {
  bucket.delete(key);
});

/**
 * Simulate the browser's direct PUT to S3. Pass `body` when the code under test
 * sniffs the file header (brand assets, contracts); otherwise zero bytes.
 */
export function putFakeObject(key: string, sizeBytes: number, contentType?: string, body: Buffer = Buffer.alloc(0)): void {
  bucket.set(key, { sizeBytes, contentType, etag: `"etag-${++etagSeq}"`, body });
}

export function resetBucket(): void {
  bucket.clear();
}
