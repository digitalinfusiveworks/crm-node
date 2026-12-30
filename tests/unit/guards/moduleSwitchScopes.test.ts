/** Single-page switches, plan / workspace rules and the public-link gate. */
import { GLOBAL_MODULES, GLOBAL_PART_KEYS, applySwitch, blockedApi, expandOff, hiddenInApp, switchLabel } from '../../../src/config/globalModules';

const pagesOf = (key: string) => GLOBAL_MODULES.flatMap((m) => m.parts).find((p) => p.key === key)!.pages!.map((p) => p.key);

describe('single-page switches', () => {
  it('TC-UNIT-GSCOPE-001 every key is unique and sits under its section', () => {
    expect(new Set(GLOBAL_PART_KEYS).size).toBe(GLOBAL_PART_KEYS.length);
    for (const m of GLOBAL_MODULES) for (const p of m.parts) for (const g of p.pages || []) expect(g.key.startsWith(`${p.key}.`)).toBe(true);
  });

  it('TC-UNIT-GSCOPE-002 switching off one page closes only that page', () => {
    const off = expandOff(['crm.sales.field-sales']);
    expect(blockedApi('GET', '/api/field-sales/visits', off)).toBeTruthy();
    expect(blockedApi('GET', '/api/leads', off)).toBeFalsy();
    expect(blockedApi('GET', '/api/deals', off)).toBeFalsy();
    const hidden = hiddenInApp(off, ['leads', 'fieldsales']);
    expect(hidden.paths).toContain('/dashboard/field-sales');
    expect(hidden.paths).not.toContain('/dashboard/leads');
    expect(hidden.permissions).toEqual(['fieldsales']);
  });

  it('TC-UNIT-GSCOPE-003 all pages off switches the section off; a section off switches its pages off', () => {
    expect(expandOff(pagesOf('crm.forms'))).toContain('crm.forms');
    expect(expandOff(['crm.forms'])).toEqual(expect.arrayContaining(pagesOf('crm.forms')));
    expect(expandOff(['crm'])).toContain('crm.forms.popup-forms');
  });

  it('TC-UNIT-GSCOPE-004 switching one page on inside a switched-off module leaves its neighbours off', () => {
    const after = expandOff(applySwitch(['crm'], ['crm.forms.popup-forms'], true));
    expect(after).not.toContain('crm');
    expect(after).not.toContain('crm.forms');
    expect(after).not.toContain('crm.forms.popup-forms');
    expect(after).toEqual(expect.arrayContaining(['crm.sales', 'crm.automation', 'crm.forms.website-forms']));
  });

  it('TC-UNIT-GSCOPE-005 switching a section on brings back pages that were all off', () => {
    expect(applySwitch(pagesOf('crm.forms'), ['crm.forms'], true)).toEqual([]);
    expect(applySwitch(['crm.forms.popup-forms'], ['crm.forms'], true)).toEqual(['crm.forms.popup-forms']);
  });

  it('TC-UNIT-GSCOPE-006 names a key for the history', () => {
    expect(switchLabel('crm.forms.popup-forms')).toBe('CRM → Forms → Popup Forms');
  });
});
