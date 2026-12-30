import fs from 'fs';
import path from 'path';

/**
 * Regression guard: src/index.ts must stay bootstrap-only.
 *
 * It used to build its own copy of the Express app, separate from src/app.ts.
 * Tests ran against app.ts while production ran index.ts, so a security fix added
 * to app.ts (blockMongoOperators) was silently missing in production. These
 * checks fail if anyone re-creates a second app or mounts anything in index.ts.
 */
const read = (rel: string) => fs.readFileSync(path.join(__dirname, '../../../src', rel), 'utf8');

describe('production entry point uses the same app the tests use', () => {
  const index = read('index.ts');
  const app = read('app.ts');

  it('TC-SEC-APP-001 @regression index.ts imports the shared app from ./app', () => {
    expect(index).toMatch(/from\s+["']\.\/app["']/);
  });

  it('TC-SEC-APP-002 @regression index.ts does not build its own Express app or mount middleware/routes', () => {
    expect(index).not.toMatch(/\bexpress\s*\(/);
    expect(index).not.toMatch(/\bapp\.(use|get|post|put|patch|delete|options|set|all)\s*\(/);
    expect(index).not.toMatch(/from\s+["']\.\/routes\//);
    expect(index).not.toMatch(/from\s+["'](cors|helmet|morgan)["']/);
  });

  it('TC-SEC-APP-003 @regression the Mongo-operator guard is wired into the shared app', () => {
    expect(app).toMatch(/app\.use\(\s*blockMongoOperators\s*\)/);
  });
});