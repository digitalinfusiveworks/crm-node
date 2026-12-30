import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Comment from '../src/models/Comment';
import { validateFileUpload } from '../src/config/fileUploads';

const MB = 1024 * 1024;
const oid = () => new mongoose.Types.ObjectId();

const base = () => ({
  workspaceId: oid(),
  module: 'task',
  entityId: oid(),
  authorId: oid(),
  authorModel: 'User',
});

test('comment uploads accept MP4, WebM and MOV video', () => {
  for (const type of ['video/mp4', 'video/webm', 'video/quicktime']) {
    assert.equal(validateFileUpload('commentAttachment', type, 5 * MB), null, type);
  }
});

test('comment uploads still accept pictures and documents', () => {
  assert.equal(validateFileUpload('commentAttachment', 'image/png', 1 * MB), null);
  assert.equal(validateFileUpload('commentAttachment', 'application/pdf', 1 * MB), null);
});

test('comment uploads allow up to 50 MB and refuse more', () => {
  assert.equal(validateFileUpload('commentAttachment', 'video/mp4', 50 * MB), null);
  assert.match(String(validateFileUpload('commentAttachment', 'video/mp4', 51 * MB)), /50MB/);
});

test('comment uploads still refuse scripts, HTML and other unsafe types', () => {
  for (const type of ['text/html', 'image/svg+xml', 'application/javascript', 'application/x-msdownload', 'audio/mpeg']) {
    assert.ok(validateFileUpload('commentAttachment', type, 1 * MB), type);
  }
});

test('video is NOT opened up for other modules by this change', () => {
  assert.ok(validateFileUpload('taskAttachment', 'video/mp4', 1 * MB));
  assert.ok(validateFileUpload('clientDocument', 'video/mp4', 1 * MB));
});

test('a comment needs text or a file', () => {
  const empty = new Comment({ ...base(), body: '' });
  assert.ok(empty.validateSync()?.errors.body, 'empty comment with no file is invalid');
});

test('a comment with only text is valid', () => {
  assert.equal(new Comment({ ...base(), body: 'looks good' }).validateSync(), undefined);
});

test('a media-only comment (no text) is valid', () => {
  assert.equal(new Comment({ ...base(), body: '', attachments: [oid()] }).validateSync(), undefined);
});

test('a comment with text and a file is valid', () => {
  assert.equal(new Comment({ ...base(), body: 'see screenshot', attachments: [oid()] }).validateSync(), undefined);
});
