/**
 * Guard. Permission module keys must be compared with utils/permissionKey (grants / sameModuleKey), never with
 * `===`: the database stores them lowercased, the code asks for camelCase, and an exact comparison silently
 * refuses people who were granted access. This scans the source and fails if one creeps back in.
 */
import fs from 'fs';
import path from 'path';
import { MODULE_SEEDS } from '../../../src/config/modules';

const SRC = path.resolve(__dirname, '../../../src');
const ALLOWED = new Set([path.join(SRC, 'utils', 'permissionKey.ts')]);
const SEED_KEYS = new Set(MODULE_SEEDS.map((s) => s.key.toLowerCase()));

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return files(full);
    return e.name.endsWith('.ts') ? [full] : [];
  });
}
const sources = files(SRC).filter((f) => !ALLOWED.has(f)).map((f) => ({ file: path.relative(SRC, f), text: fs.readFileSync(f, 'utf8') }));

describe('guard — permission module keys are never compared exactly', () => {
  it('TC-UNIT-GUARD-001 @smoke no `x.module === "<one of our modules>"` anywhere in src', () => {
    const offenders: string[] = [];
    const re = /\.module\s*(?:===|==|!==|!=)\s*['"]([A-Za-z]+)['"]/g;
    for (const { file, text } of sources) {
      text.split('\n').forEach((line, i) => {
        for (const m of line.matchAll(re)) if (SEED_KEYS.has(m[1].toLowerCase())) offenders.push(`${file}:${i + 1}  ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it('TC-UNIT-GUARD-002 @smoke no `p.module === <anything>` on a permissions entry either', () => {
    const offenders: string[] = [];
    const re = /\b(?:p|perm|permission|entry)\.module\s*(?:===|==|!==|!=)/;
    for (const { file, text } of sources) {
      text.split('\n').forEach((line, i) => { if (re.test(line)) offenders.push(`${file}:${i + 1}  ${line.trim()}`); });
    }
    expect(offenders).toEqual([]);
  });

  it('TC-UNIT-GUARD-003 @regression the guard itself works: it would catch the old pattern', () => {
    const re = /\.module\s*(?:===|==|!==|!=)\s*['"]([A-Za-z]+)['"]/g;
    const bad = `member.permissions.some((p) => p.module === 'fieldSales' && p.permission?.read)`;
    expect([...bad.matchAll(re)].map((m) => m[1])).toEqual(['fieldSales']);
    expect(SEED_KEYS.has('fieldsales')).toBe(true);
    // …and it does not cry wolf about unrelated `.module` fields such as file assets
    const fine = `if (fileAsset.module === 'brandAsset') return;`;
    expect([...fine.matchAll(re)].some((m) => SEED_KEYS.has(m[1].toLowerCase()))).toBe(false);
  });
});
