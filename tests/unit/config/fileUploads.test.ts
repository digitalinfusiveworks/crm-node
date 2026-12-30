import { FILE_MODULE_KEYS, FILE_MODULE_RULES, isFileModule, validateFileUpload } from '../../../src/config/fileUploads';

const MB = 1024 * 1024;

describe('config/fileUploads', () => {
  it('TC-UNIT-FILECFG-001 exposes every documented module', () => {
    expect([...FILE_MODULE_KEYS].sort()).toEqual([
      'avatar', 'blogCoverImage', 'brandAsset', 'clientDocument', 'commentAttachment', 'companyLogo', 'contractDocument',
      'expenseDocument', 'fieldVisit', 'formSubmissionFile', 'generic', 'identityDocument', 'projectDocument',
      'supportTicketAttachment', 'taskAttachment', 'wfhAttachment',
    ]);
  });

  it('TC-UNIT-FILECFG-002 isFileModule is a strict type guard', () => {
    expect(isFileModule('avatar')).toBe(true);
    expect(isFileModule('Avatar')).toBe(false);
    expect(isFileModule('invoices')).toBe(false);
  });

  it('TC-UNIT-FILECFG-003 accepts an allowed image within the 5MB avatar limit', () => {
    expect(validateFileUpload('avatar', 'image/png', 5 * MB)).toBeNull();
  });

  it('TC-UNIT-FILECFG-004 rejects a PDF as an avatar', () => {
    expect(validateFileUpload('avatar', 'application/pdf', 1000)).toBe('File type application/pdf is not allowed for avatar');
  });

  it('TC-UNIT-FILECFG-005 rejects a file 1 byte over the limit', () => {
    expect(validateFileUpload('avatar', 'image/jpeg', 5 * MB + 1)).toBe('File exceeds the 5MB limit for avatar');
    expect(validateFileUpload('clientDocument', 'application/pdf', 20 * MB + 1)).toBe('File exceeds the 20MB limit for clientDocument');
  });

  it('TC-UNIT-FILECFG-006 document modules accept office docs and CSV', () => {
    for (const mime of ['application/pdf', 'text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']) {
      expect(validateFileUpload('supportTicketAttachment', mime, 10)).toBeNull();
    }
  });

  it('TC-UNIT-FILECFG-007 never allows executables or HTML anywhere', () => {
    for (const mod of FILE_MODULE_KEYS) {
      for (const mime of ['application/x-msdownload', 'text/html', 'application/javascript', 'application/x-sh']) {
        expect(FILE_MODULE_RULES[mod].allowedMimeTypes).not.toContain(mime);
      }
    }
  });

  it('TC-UNIT-FILECFG-009 SVG (which can carry script) is only accepted for brand assets', () => {
    const svgModules = FILE_MODULE_KEYS.filter((m) => FILE_MODULE_RULES[m].allowedMimeTypes.includes('image/svg+xml'));
    expect(svgModules).toEqual(['brandAsset']);
  });

  it('TC-UNIT-FILECFG-010 identity documents reject GIFs; archives only for task/project files', () => {
    expect(validateFileUpload('identityDocument', 'image/gif', 10)).toMatch(/not allowed/);
    expect(validateFileUpload('taskAttachment', 'application/zip', 10)).toBeNull();
    expect(validateFileUpload('clientDocument', 'application/zip', 10)).toMatch(/not allowed/);
    expect(validateFileUpload('projectDocument', 'application/zip', 50 * MB + 1)).toMatch(/50MB/);
  });

  it('TC-UNIT-FILECFG-008 unknown module returns an error instead of throwing', () => {
    expect(validateFileUpload('nope' as any, 'image/png', 1)).toBe('Unknown file module: nope');
  });
});
