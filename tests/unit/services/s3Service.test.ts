const send = jest.fn();
const getSignedUrl = jest.fn(async (_c: any, cmd: any, opts: any) => `https://signed/${cmd.input.Key}?ttl=${opts.expiresIn}`);

jest.mock('@aws-sdk/client-s3', () => {
  class Cmd { constructor(public input: any) {} }
  return {
    S3Client: jest.fn().mockImplementation(() => ({ send })),
    PutObjectCommand: class extends Cmd {},
    GetObjectCommand: class extends Cmd {},
    HeadObjectCommand: class extends Cmd {},
    DeleteObjectCommand: class extends Cmd {},
  };
});
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: (...a: any[]) => (getSignedUrl as any)(...a) }));

import * as s3 from '../../../src/services/s3Service';

describe('services/s3Service', () => {
  beforeEach(() => {
    send.mockReset();
    process.env.AWS_REGION = 'us-east-1';
    process.env.AWS_S3_BUCKET = 'test-bucket';
  });

  describe('buildObjectKey', () => {
    it('TC-UNIT-S3-001 namespaces keys under keywordsfly/{workspace}/{module}/{entity}/{uuid}-{name}', () => {
      const key = s3.buildObjectKey({ workspaceId: 'ws1', module: 'avatar', entityId: 'e1', fileName: 'Me.PNG' });
      expect(key).toMatch(/^keywordsfly\/ws1\/avatar\/e1\/[0-9a-f-]{36}-me\.png$/);
    });

    it('TC-UNIT-S3-002 uses "_" when there is no entity', () => {
      expect(s3.buildObjectKey({ workspaceId: 'ws1', module: 'generic', fileName: 'a.pdf' })).toMatch(/^keywordsfly\/ws1\/generic\/_\//);
    });

    it('TC-UNIT-S3-003 slugifies unsafe file names (path traversal, spaces, unicode)', () => {
      const key = s3.buildObjectKey({ workspaceId: 'ws', module: 'generic', fileName: '../../etc/My Résumé (final).PDF' });
      const name = key.split('/').pop()!;
      expect(name).toMatch(/^[0-9a-f-]{36}-[a-z0-9._-]+\.pdf$/);
      expect(key.split('/')).toHaveLength(5);
    });

    it('TC-UNIT-S3-004 falls back to "file" for an empty name', () => {
      expect(s3.buildObjectKey({ workspaceId: 'ws', module: 'generic', fileName: '' })).toMatch(/-file$/);
    });

    it('TC-UNIT-S3-005 every key is unique', () => {
      const keys = new Set(Array.from({ length: 50 }, () => s3.buildObjectKey({ workspaceId: 'w', module: 'generic', fileName: 'a.txt' })));
      expect(keys.size).toBe(50);
    });
  });

  it('TC-UNIT-S3-006 presigned PUT defaults to a 5-minute TTL', async () => {
    await expect(s3.getPresignedUploadUrl({ key: 'k1', contentType: 'image/png' })).resolves.toBe('https://signed/k1?ttl=300');
  });

  it('TC-UNIT-S3-007 presigned GET defaults to 10 minutes and sets an attachment filename', async () => {
    await expect(s3.getPresignedDownloadUrl({ key: 'k2', downloadFileName: 'a"b.pdf' })).resolves.toBe('https://signed/k2?ttl=600');
    const calls = getSignedUrl.mock.calls;
    const cmd = calls[calls.length - 1][1];
    expect(cmd.input.ResponseContentDisposition).toBe('attachment; filename="ab.pdf"');
  });

  it('TC-UNIT-S3-008 headObject returns size/type, or null when the object is missing', async () => {
    send.mockResolvedValueOnce({ ContentLength: 42, ContentType: 'image/png' });
    await expect(s3.headObject('k')).resolves.toEqual({ sizeBytes: 42, contentType: 'image/png' });
    send.mockRejectedValueOnce(Object.assign(new Error('nf'), { name: 'NotFound' }));
    await expect(s3.headObject('k')).resolves.toBeNull();
    send.mockRejectedValueOnce({ $metadata: { httpStatusCode: 404 } });
    await expect(s3.headObject('k')).resolves.toBeNull();
  });

  it('TC-UNIT-S3-009 headObject re-throws non-404 errors', async () => {
    send.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
    await expect(s3.headObject('k')).rejects.toThrow('denied');
  });

  it('TC-UNIT-S3-010 deleteObject sends a DeleteObjectCommand for the bucket/key', async () => {
    send.mockResolvedValueOnce({});
    await s3.deleteObject('k9');
    expect(send.mock.calls[0][0].input).toEqual({ Bucket: 'test-bucket', Key: 'k9' });
  });

  it('TC-UNIT-S3-011 missing bucket / region configuration fails loudly', async () => {
    delete process.env.AWS_S3_BUCKET;
    expect(() => s3.getBucketName()).toThrow('AWS_S3_BUCKET is not defined');
    process.env.AWS_S3_BUCKET = 'b';
    delete process.env.AWS_REGION;
    await expect(s3.deleteObject('k')).rejects.toThrow('AWS_REGION is not defined');
  });
});
