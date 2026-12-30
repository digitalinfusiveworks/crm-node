// One-off sanity check for the S3 file-storage setup (src/services/s3Service.ts,
// src/config/fileUploads.ts). Run this directly with `node` — plain JS, not
// through the TS build, same as the other one-off scripts in this folder —
// so it works even before `npm run build` has been run.
//
// What it does: builds an object key the same way s3Service.buildObjectKey()
// does, requests a presigned PUT url, uploads a tiny text file straight to
// S3, HEADs it to confirm it landed, downloads it back via a presigned GET
// url and checks the content matches, then deletes it and confirms it's
// gone. Doesn't touch Mongo or the Express app at all — this only proves
// AWS_REGION / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_S3_BUCKET and
// the bucket's IAM policy are correctly wired up.
//
// Usage: node scripts/validate-s3-setup.js
// (must be run from a machine/terminal with real internet access to AWS —
// won't work from a network-locked-down sandbox)

require('dotenv').config();
const crypto = require('crypto');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const REGION = process.env.AWS_REGION;
const BUCKET = process.env.AWS_S3_BUCKET;
const TEST_CONTENT = 'Hello from the S3 storage validation script — ' + new Date().toISOString();

function fail(msg) {
  console.error('\n✗ VALIDATION FAILED:', msg);
  process.exit(1);
}

async function main() {
  console.log('Config check:');
  console.log('  AWS_REGION           =', REGION || '(missing)');
  console.log('  AWS_S3_BUCKET        =', BUCKET || '(missing)');
  console.log('  AWS_ACCESS_KEY_ID    =', process.env.AWS_ACCESS_KEY_ID ? '(set)' : '(missing)');
  console.log('  AWS_SECRET_ACCESS_KEY=', process.env.AWS_SECRET_ACCESS_KEY ? '(set)' : '(missing)');
  if (!REGION || !BUCKET) fail('AWS_REGION and AWS_S3_BUCKET must both be set in .env');
  if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
    fail('AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY must both be set in .env');
  }

  const client = new S3Client({ region: REGION });
  const key = `validation-test/generic/_/${crypto.randomUUID()}-hello.txt`;

  console.log('\n1) Requesting presigned PUT url...');
  const uploadUrl = await getSignedUrl(
    client,
    new PutObjectCommand({ Bucket: BUCKET, Key: key, ContentType: 'text/plain' }),
    { expiresIn: 300 }
  );
  console.log('   ok');

  console.log('2) PUT-ing test content directly to S3...');
  const putRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain' },
    body: TEST_CONTENT,
  });
  if (!putRes.ok) fail(`PUT failed: ${putRes.status} ${await putRes.text()}`);
  console.log('   status', putRes.status);

  console.log('3) HeadObject to confirm it landed...');
  const head = await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
  console.log('   sizeBytes:', head.ContentLength, 'contentType:', head.ContentType);
  if (head.ContentLength !== Buffer.byteLength(TEST_CONTENT)) fail('size mismatch after upload');

  console.log('4) Requesting presigned GET url and downloading...');
  const downloadUrl = await getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: BUCKET, Key: key }),
    { expiresIn: 300 }
  );
  const getRes = await fetch(downloadUrl);
  if (!getRes.ok) fail(`GET failed: ${getRes.status}`);
  const downloaded = await getRes.text();
  if (downloaded !== TEST_CONTENT) fail('downloaded content does not match what was uploaded');
  console.log('   content matches ✔');

  console.log('5) Deleting the test object...');
  await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));

  console.log('6) Confirming it is actually gone...');
  try {
    await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    fail('object still exists after delete!');
  } catch (err) {
    if (err.$metadata?.httpStatusCode !== 404 && err.name !== 'NotFound') throw err;
    console.log('   confirmed deleted ✔');
  }

  console.log('\n✓ ALL CHECKS PASSED — S3 credentials, bucket, and IAM policy are working end to end.');
}

main().catch((err) => fail(err.message));
