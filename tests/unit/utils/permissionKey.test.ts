/** utils/permissionKey.ts — module keys are compared ignoring letter case. */
import { normModuleKey, sameModuleKey, grants } from '../../../src/utils/permissionKey';

describe('utils/permissionKey', () => {
  it('TC-UNIT-PK-001 normModuleKey lowercases, and copes with nothing', () => {
    expect(normModuleKey('salesTargets')).toBe('salestargets');
    expect(normModuleKey('LEADS')).toBe('leads');
    expect(normModuleKey(undefined)).toBe('');
    expect(normModuleKey(null)).toBe('');
  });

  it('TC-UNIT-PK-002 sameModuleKey ignores case and nothing else', () => {
    expect(sameModuleKey('fieldSales', 'fieldsales')).toBe(true);
    expect(sameModuleKey('FIELDSALES', 'fieldSales')).toBe(true);
    expect(sameModuleKey('fieldSales', 'fieldSale')).toBe(false);
    expect(sameModuleKey('fieldSales', 'field sales')).toBe(false);
    expect(sameModuleKey('', 'x')).toBe(false);
  });

  describe('grants', () => {
    const perms = [
      { module: 'leads', permission: { read: true, write: false } },
      { module: 'salestargets', permission: { read: true, write: true, update: true, delete: false } },
    ];

    it('TC-UNIT-PK-003 finds a grant whichever spelling is asked for', () => {
      expect(grants(perms, 'salesTargets', 'read')).toBe(true);
      expect(grants(perms, 'salestargets', 'write')).toBe(true);
      expect(grants(perms, 'SALESTARGETS', 'update')).toBe(true);
    });

    it('TC-UNIT-PK-004 respects the action', () => {
      expect(grants(perms, 'salesTargets', 'delete')).toBe(false);
      expect(grants(perms, 'leads', 'write')).toBe(false);
      expect(grants(perms, 'leads', 'update')).toBe(false); // not mentioned at all
    });

    it('TC-UNIT-PK-005 a module that is not there, or no permissions at all, grants nothing', () => {
      expect(grants(perms, 'deals', 'read')).toBe(false);
      expect(grants([], 'leads', 'read')).toBe(false);
      expect(grants(undefined, 'leads', 'read')).toBe(false);
      expect(grants(null, 'leads', 'read')).toBe(false);
    });

    it('TC-UNIT-PK-006 an entry with no permission object, or a missing module, never throws', () => {
      expect(grants([{ module: 'leads' }, { permission: { read: true } }, { module: 'x', permission: null }], 'leads', 'read')).toBe(false);
    });

    it('TC-UNIT-PK-007 two spellings of one module: either granting is enough', () => {
      const twice = [{ module: 'fieldsales', permission: { read: false } }, { module: 'fieldSales', permission: { read: true } }];
      expect(grants(twice, 'fieldSales', 'read')).toBe(true);
    });

    it('TC-UNIT-PK-008 works on a frozen / readonly array', () => {
      expect(grants(Object.freeze([...perms]) as any, 'leads', 'read')).toBe(true);
    });
  });
});
