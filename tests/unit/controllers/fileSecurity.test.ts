/** A file is not yours just because you are in the same workspace. */
const query = (value: any) => ({ select: () => query(value), populate: () => query(value), sort: () => query(value), lean: () => Promise.resolve(value) });

jest.mock('../../../src/models/FileAsset', () => ({ __esModule: true, default: { findOne: jest.fn(), find: jest.fn() } }));
jest.mock('../../../src/models/TeamMember', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../../src/models/IdentityDocument', () => ({ __esModule: true, default: { exists: jest.fn(), findOne: jest.fn() } }));
jest.mock('../../../src/models/Expense', () => ({ __esModule: true, default: { exists: jest.fn() } }));
jest.mock('../../../src/utils/projectVisibility', () => ({ findVisibleProject: jest.fn(), canWriteProject: jest.fn() }));
jest.mock('../../../src/services/s3Service', () => ({
  ...jest.requireActual('../../../src/services/s3Service'),
  deleteObject: jest.fn(), getPresignedDownloadUrl: jest.fn().mockResolvedValue('https://signed'),
}));

import { deleteFile, listFiles, getDownloadUrl } from '../../../src/controllers/files';
import { getDownloadUrl as projectUrl, deleteAttachment } from '../../../src/controllers/attachments';

const FileAsset = require('../../../src/models/FileAsset').default;
const TeamMember = require('../../../src/models/TeamMember').default;
const IdentityDocument = require('../../../src/models/IdentityDocument').default;
const Expense = require('../../../src/models/Expense').default;
const visibility = require('../../../src/utils/projectVisibility');
const s3 = require('../../../src/services/s3Service');

const ME = '507f1f77bcf86cd799439011';
const OTHER = '507f1f77bcf86cd799439012';
const PROJECT = '507f1f77bcf86cd799439013';

const file = (over: any = {}) => ({ _id: 'f1', workspaceId: 'w1', module: 'generic', key: 'k', mimeType: 'application/pdf', originalName: 'a.pdf', uploadedBy: OTHER, save: jest.fn(), ...over });
const call = async (handler: any, req: any) => {
  const res: any = { statusCode: 200, headersSent: false, status(c: number) { this.statusCode = c; return this; }, json(b: any) { this.body = b; return this; } };
  await handler({ query: {}, params: { id: 'f1' }, userId: ME, workspaceId: 'w1', accountType: 'member', ...req }, res);
  return res;
};
const found = (f: any) => FileAsset.findOne.mockReturnValue(Object.assign(Promise.resolve(f), query(f)));

describe('file access', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    TeamMember.findById.mockReturnValue(query({ role: { accessLevel: 'Executive' }, permissions: [] }));
    IdentityDocument.exists.mockResolvedValue(null);
    IdentityDocument.findOne.mockReturnValue(query({ employeeId: OTHER }));
    Expense.exists.mockResolvedValue(null);
    visibility.findVisibleProject.mockResolvedValue({ _id: PROJECT });
  });

  it('TC-SECF-001 a member cannot delete a colleague’s file', async () => {
    const f = file(); found(f);
    expect((await call(deleteFile, {})).statusCode).toBe(403);
    expect(s3.deleteObject).not.toHaveBeenCalled();
    expect(f.save).not.toHaveBeenCalled();
  });

  it('TC-SECF-002 the uploader, the owner and an admin can, and it is recorded who did', async () => {
    for (const [who, over] of [['uploader', {}], ['owner', { accountType: 'owner', userId: OTHER }], ['admin', {}]] as const) {
      const f: any = file(who === 'uploader' ? { uploadedBy: ME } : {}); found(f);
      if (who === 'admin') TeamMember.findById.mockReturnValue(query({ role: { accessLevel: 'Admin' } }));
      expect((await call(deleteFile, over)).statusCode).toBe(200);
      expect(String(f.deletedBy)).toBe((over as any).userId || ME);
    }
    expect(s3.deleteObject).toHaveBeenCalledTimes(3);
  });

  it('TC-SECF-003 a submitted identity document or expense receipt stays, even for its uploader', async () => {
    found(file({ module: 'identityDocument', uploadedBy: ME })); IdentityDocument.exists.mockResolvedValue({ _id: 'd' });
    expect((await call(deleteFile, {})).statusCode).toBe(403);
    found(file({ module: 'expenseDocument', uploadedBy: ME })); Expense.exists.mockResolvedValue({ _id: 'e' });
    expect((await call(deleteFile, {})).statusCode).toBe(403);
    expect(s3.deleteObject).not.toHaveBeenCalled();
  });

  it('TC-SECF-004 the list leaves out other people’s identity documents and closed projects', async () => {
    FileAsset.find.mockReturnValue(query([
      file({ _id: 'id', module: 'identityDocument' }), file({ _id: 'secret', module: 'projectDocument', projectId: PROJECT }), file({ _id: 'open' }),
    ]));
    visibility.findVisibleProject.mockResolvedValue(null);
    expect((await call(listFiles, {})).body.files.map((f: any) => f._id)).toEqual(['open']);
  });

  it('TC-SECF-005 a file of a closed project has no link', async () => {
    found(file({ module: 'projectDocument', projectId: PROJECT })); visibility.findVisibleProject.mockResolvedValue(null);
    expect((await call(getDownloadUrl, {})).statusCode).toBe(404);
    expect(s3.getPresignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('TC-SECF-006 the project routes refuse any file that is not that project’s', async () => {
    for (const f of [file({ module: 'identityDocument', uploadedBy: ME }), file({ projectId: OTHER, uploadedBy: ME })]) {
      found(f);
      const params = { id: PROJECT, fileId: 'f1' };
      expect((await call(projectUrl, { params })).statusCode).toBe(404);
      expect((await call(deleteAttachment, { params })).statusCode).toBe(404);
    }
    expect(s3.getPresignedDownloadUrl).not.toHaveBeenCalled();
    expect(s3.deleteObject).not.toHaveBeenCalled();
  });

  it('TC-SECF-007 the project’s own file still opens', async () => {
    found(file({ module: 'projectDocument', projectId: PROJECT }));
    expect((await call(projectUrl, { params: { id: PROJECT, fileId: 'f1' } })).body.url).toBe('https://signed');
  });
});
