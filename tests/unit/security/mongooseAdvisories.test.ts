/**
 * Regression tests for the mongoose advisories fixed by upgrading to >= 9.11.4.
 * They need no database: each one exercises the in-memory code path named in the
 * advisory and fails on mongoose 9.11.1.
 */
import fs from 'fs';
import path from 'path';
import mongoose, { Schema } from 'mongoose';
import { castFilter } from '../../../src/utils/mongoCast';

/** Every .ts file under src/ with its text. The guards below run on stripComments(text), so a comment that merely mentions a pattern does not trip them. */
function sourceFiles(): Array<{ file: string; text: string }> {
  const root = path.resolve(__dirname, '../../../src');
  const out: Array<{ file: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts')) out.push({ file: path.relative(root, p).replace(/\\/g, '/'), text: fs.readFileSync(p, 'utf8') });
    }
  };
  walk(root);
  return out;
}
const stripComments = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('mongoose advisories (fixed in 9.11.4)', () => {
  it('TC-SEC-MG-001 @regression CVE-2026-125117: dotted "toString.call" keys cannot overwrite Object.prototype.toString.call', () => {
    const Item = mongoose.model('AdvisoryItem125117', new Schema({ name: String, meta: {} }));

    new Item(JSON.parse('{"meta.toString.call": 1}'));
    expect(typeof Object.prototype.toString.call).toBe('function');

    const doc = new Item({});
    doc.set(JSON.parse('{"meta.toString.call": 1}'));
    expect(typeof Object.prototype.toString.call).toBe('function');
  });

  it('TC-SEC-MG-002 @regression CVE-2026-125117: hydrating a stored "toString" field cannot overwrite Object.prototype.toString.call', () => {
    const Loose = mongoose.model('AdvisoryLoose125117', new Schema({ name: String }, { strict: false }));
    Loose.hydrate(JSON.parse('{"name":"evil","toString":{"call":1}}'));
    expect(typeof Object.prototype.toString.call).toBe('function');
  });

  it('TC-SEC-MG-003 @regression CVE-2026-125117: an untrusted findOneAndReplace body cannot overwrite Object.prototype.toString.call', () => {
    const Doc = mongoose.model('AdvisoryDoc125117', new Schema({ name: String }));
    Doc.findOneAndReplace({}, JSON.parse('{"toString":{"call":1}}'));
    expect(typeof Object.prototype.toString.call).toBe('function');
  });

  it('TC-SEC-MG-004 @regression CVE-2026-125116: a "__t" of "constructor" does not turn a raw object into the stored document', () => {
    const Base = mongoose.model('AdvisoryBase125116', new Schema({ name: String, age: Number }));
    Base.discriminator('AdvisoryChild125116', new Schema({ extra: String }));

    const doc = new Base({ name: 'x', __t: 'constructor' });
    expect(doc instanceof mongoose.Document).toBe(true);
    expect(() => new Base({ name: 'x', __t: 'toString' })).not.toThrow();
  });

  it('TC-SEC-MG-005 @regression CVE-2026-125116: hydrating a stored document with a hostile "__t" does not throw', () => {
    const Base = mongoose.model('AdvisoryBaseHydrate125116', new Schema({ name: String }));
    Base.discriminator('AdvisoryChildHydrate125116', new Schema({ extra: String }));

    expect(() => Base.hydrate({ name: 'x', __t: 'constructor' })).not.toThrow();
    expect(() => castFilter(Base as any, { __t: 'constructor' })).not.toThrow();
  });

  it('TC-SEC-MG-007 @regression CVE-2026-125118: Schema#virtual() refuses __proto__ / constructor / prototype path segments', () => {
    const schema = new Schema({ a: String });
    for (const hostile of ['__proto__.polluted', 'constructor.prototype.opol', 'hasOwnProperty.__proto__.fpol']) {
      expect(() => schema.virtual(hostile)).toThrow(/special property/);
    }
    expect(({} as any).polluted).toBeUndefined();
    expect(({} as any).opol).toBeUndefined();
    expect((function () { /* any function */ } as any).fpol).toBeUndefined();
  });

  describe('code-level guards: patterns the advisories need are absent from src/', () => {
    const files = sourceFiles().map((f) => ({ ...f, code: stripComments(f.text) }));

    it('TC-SEC-MG-006 @regression CVE-2026-125116: src/ defines no discriminators and never skips validation', () => {
      // The advisory needs a discriminator (or a bulkWrite with skipValidation) to be exploitable. None exist today, so
      // the only protection needed is the 9.11.4 upgrade. If you add one on purpose, review how its key can be set
      // (the request guard already refuses "__t") and then add the file here.
      const allowed: string[] = [];
      const hits = files.filter((f) => /\.discriminator\s*\(|discriminatorKey|skipValidation/.test(f.code) && !allowed.includes(f.file));
      expect(hits.map((f) => f.file)).toEqual([]);
    });

    it('TC-SEC-MG-008 @regression CVE-2026-125118: src/ never calls Schema#virtual()', () => {
      // The advisory pollutes Object.prototype through attacker-influenced virtual names. There are no virtuals today;
      // if one is added, its name must be a literal, never request data - then list the file here.
      const allowed: string[] = [];
      const hits = files.filter((f) => /\.virtual\s*\(/.test(f.code) && !allowed.includes(f.file));
      expect(hits.map((f) => f.file)).toEqual([]);
    });

    it('TC-SEC-MG-009 @regression CVE-2026-125118: every schema is built from a literal definition, never from request-shaped data', () => {
      // `new Schema({ ... })` is fine. `new Schema(someVariable)` (or .add()/.path() with a computed name) is how
      // user-chosen field names would reach mongoose, so each such site must be reviewed and listed.
      const allowedVariable: Record<string, string> = {
        'models/ClientDocument.ts': 'model() helper - called only with literal definitions in the same file',
      };
      const dynamic = files
        .filter((f) => /new\s+(?:mongoose\.)?Schema\(\s*(?!\{)[A-Za-z_$]/.test(f.code) && !(f.file in allowedVariable))
        .map((f) => f.file);
      expect(dynamic).toEqual([]);

      const mutating = files.filter((f) => /\b\w*[sS]chema\w*\.(?:add|path|remove)\s*\(/.test(f.code)).map((f) => f.file);
      expect(mutating).toEqual([]);
    });
  });
});
