/**
 * Guard: MongoDB refuses some operators ($ne, $nin, $not, $exists: false …) in a partial index. The index is then
 * never built: unique rules silently stop working in production, and every integration test fails during setup.
 * This checks every model's declared indexes without needing a database.
 */
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';

const ALLOWED = new Set(['$eq', '$gt', '$gte', '$lt', '$lte', '$type', '$exists', '$and', '$or', '$in']);

function badOperators(value: any): string[] {
  if (Array.isArray(value)) return value.flatMap(badOperators);
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return [];
  return Object.entries(value).flatMap(([key, v]) => {
    if (key === '$exists' && v !== true) return ['$exists: false'];
    if (key.startsWith('$') && !ALLOWED.has(key)) return [key];
    return badOperators(v);
  });
}

describe('guard — partial indexes', () => {
  it('TC-GUARD-010 @smoke every partial index only uses operators MongoDB supports', () => {
    const dir = path.resolve(__dirname, '../../../src/models');
    for (const file of fs.readdirSync(dir)) if (file.endsWith('.ts') && !file.endsWith('.d.ts')) require(path.join(dir, file));

    const problems: string[] = [];
    let checked = 0;
    for (const model of Object.values(mongoose.models)) {
      for (const [keys, options] of model.schema.indexes()) {
        const filter = (options as any)?.partialFilterExpression;
        if (!filter) continue;
        checked += 1;
        for (const op of badOperators(filter)) problems.push(`${model.modelName} ${JSON.stringify(keys)}: ${op}`);
      }
    }
    expect(checked).toBeGreaterThan(10);
    expect(problems).toEqual([]);
  });
});
