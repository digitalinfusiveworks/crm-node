import fs from 'fs';
import path from 'path';
import { GLOBAL_MODULES, blockedApi, expandOff, hiddenInApp, isPermissionOff } from '../../../src/config/globalModules';
import { MODULE_SEEDS } from '../../../src/config/modules';

/** Workspace keys that have no switch. */
const CORE_PERMISSIONS = ['team', 'settings', 'billing'];
/** API mounts that are core, public or platform-admin: never closed by Admin → Global modules. */
const CORE_APIS = ['/api/auth', '/api/billing', '/api/superadmin', '/api/webhooks', '/api/public', '/api/team', '/api/roles', '/api/modules',
  '/api/jobs', '/api/comments', '/api/files', '/api/search', '/api/notifications', '/api/email-notifications', '/api/email-verification', '/api/kb', '/api/reports',
  '/api/finance', '/api/payroll/audit', '/api/payroll/exports', '/api/contact-inquiries', '/api/women-applications', '/api/demo-requests',
  '/api/glossary', '/api/guides', '/api/media', '/api/blog', '/api/internal-links', '/api/seo-visibility', '/api/seo-audit',
  '/api/v1/marketing', '/api/v1/webhooks', '/api-docs', '/api/v1/pricing', '/api/v1/public'];
/** '/api' itself is the employee-salary router, whose paths are listed under HRMS → Payroll. */
const EXACT_CORE = ['/api'];

const off = (...keys: string[]) => expandOff(keys);

describe('TC-UNIT-GMOD global modules', () => {
  it('TC-UNIT-GMOD-001 @smoke every permission key belongs to a module (add new keys to config/globalModules.ts)', () => {
    const missing = MODULE_SEEDS.map((m) => m.key.toLowerCase()).filter((k) => !CORE_PERMISSIONS.includes(k))
      .filter((k) => !isPermissionOff(k, off(...GLOBAL_MODULES.map((m) => m.key))));
    expect(missing).toEqual([]);
  });

  it('TC-UNIT-GMOD-002 @smoke every API mount is either in a module or listed as core', () => {
    const app = fs.readFileSync(path.join(__dirname, '../../../src/app.ts'), 'utf8');
    const mounts = [...app.matchAll(/app\.use\(\s*(?:\[\s*)?["'](\/api[^"']*)["']/g)].map((m) => m[1]);
    const all = off(...GLOBAL_MODULES.map((m) => m.key));
    const missing = mounts.filter((p) => !blockedApi('POST', p, all) && !EXACT_CORE.includes(p) && !CORE_APIS.some((c) => p === c || p.startsWith(c + '/')));
    expect(missing).toEqual([]);
  });

  it('TC-UNIT-GMOD-003 switching one part off leaves its siblings on', () => {
    const list = off('crm.forms');
    expect(blockedApi('GET', '/api/forms', list)?.key).toBe('crm.forms');
    expect(blockedApi('GET', '/api/leads', list)).toBeNull();
    expect(isPermissionOff('popupForms', list)).toBe(true);
    expect(isPermissionOff('leads', list)).toBe(false);
    expect(hiddenInApp(list, []).paths).toContain('/dashboard/forms');
    expect(hiddenInApp(list, []).paths).not.toContain('/dashboard/leads');
  });

  it('TC-UNIT-GMOD-004 a module with every part off is off, and the other way round', () => {
    expect(off('crm.sales', 'crm.forms', 'crm.automation')).toContain('crm');
    expect(off('crm')).toEqual(expect.arrayContaining(['crm.sales', 'crm.forms', 'crm.automation']));
  });

  it('TC-UNIT-GMOD-005 a key shared by several parts stays until all of them are off', () => {
    expect(isPermissionOff('marketing', off('marketing.publish'))).toBe(false);
    expect(isPermissionOff('marketing', off('marketing.publish', 'marketing.grow', 'marketing.measure'))).toBe(true);
    expect(isPermissionOff('marketingSettings', off('marketing.publish'))).toBe(false);
  });

  it('TC-UNIT-GMOD-006 data another part needs can still be read, not changed', () => {
    const list = off('clients.directory');
    expect(blockedApi('GET', '/api/clients', list)).toBeNull();
    expect(blockedApi('POST', '/api/clients', list)?.key).toBe('clients.directory');
    expect(blockedApi('GET', '/api/clients', off('clients'))?.key).toBe('clients');
  });

  it('TC-UNIT-GMOD-007 the most specific API wins', () => {
    const list = off('hrms.payroll');
    expect(blockedApi('GET', '/api/employees/abc/salary', list)?.key).toBe('hrms.payroll');
    expect(blockedApi('GET', '/api/employees/abc', list)).toBeNull();
    expect(blockedApi('GET', '/api/finance/configuration', off('finance.tax'))).toBeNull();
  });
});
