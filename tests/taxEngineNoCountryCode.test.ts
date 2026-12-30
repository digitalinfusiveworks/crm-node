import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const dir = path.join(__dirname, '..', 'src', 'services', 'finance', 'tax');

// Country-specific knowledge must live in rule data, never in the engine code.
test('the tax engine source names no country, region or tax scheme', () => {
  const display = new Intl.DisplayNames(['en'], { type: 'region' });
  const names = new Set<string>();
  const codes = new Set<string>();
  for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
    const code = String.fromCharCode(a, b);
    const name = display.of(code);
    if (name && name !== code) { codes.add(code); names.add(name); }
  }
  const schemes = /\b(GST|CGST|SGST|IGST|UTGST|VAT|HST|PST|QST)\b/;
  const exempt = new Set(['IN', 'ID', 'IS', 'IT', 'NO', 'OR', 'TO', 'AS', 'AT', 'BE', 'BY', 'DO', 'GO', 'HE', 'IF', 'ME', 'MY', 'NE', 'OF', 'ON', 'SO', 'UP', 'US', 'WE', 'AM', 'AN', 'PM', 'TV']);
  const offenders: string[] = [];
  for (const file of readdirSync(dir).filter(f => f.endsWith('.ts') && f !== 'store.ts')) {
    const source = readFileSync(path.join(dir, file), 'utf8');
    for (const [, literal] of source.matchAll(/(['"`])((?:\\.|(?!\1).)*)\1/g).map(m => [m[0], m[2]] as const)) {
      if (codes.has(literal) && !exempt.has(literal)) offenders.push(`${file}: "${literal}"`);
      if (names.has(literal)) offenders.push(`${file}: "${literal}"`);
    }
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    if (schemes.test(code)) offenders.push(`${file}: names a tax scheme`);
  }
  assert.deepEqual(offenders, []);
});
