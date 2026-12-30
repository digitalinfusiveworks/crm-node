/**
 * Builds an inventory of every HTTP endpoint the app exposes by reading
 * src/app.ts (router mounts) and each src/routes/*.ts file (route definitions).
 * Used by the auth-coverage sweep in tests/integration/routeInventory.test.ts so
 * that a NEW route is automatically checked without anyone writing a test for it.
 */
import fs from 'fs';
import path from 'path';

export interface RouteDef { method: 'get' | 'post' | 'put' | 'patch' | 'delete'; path: string; file: string; guards: string }

const ROOT = path.resolve(__dirname, '../../src');

function mounts(): Array<{ prefixes: string[]; file: string }> {
  const app = fs.readFileSync(path.join(ROOT, 'app.ts'), 'utf8');
  const imports = new Map<string, string>();
  for (const m of app.matchAll(/import\s+(\w+)\s+from\s+["']\.\/routes\/([\w.]+)["']/g)) imports.set(m[1], m[2]);
  const out: Array<{ prefixes: string[]; file: string }> = [];
  for (const m of app.matchAll(/app\.use\(\s*(\[[^\]]*\]|["'][^"']+["'])\s*,([^;]*?)\);/gs)) {
    const prefixes = [...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
    const handlerNames = m[2].split(',').map((x) => x.trim()).filter(Boolean);
    const router = handlerNames.reverse().find((h) => imports.has(h));
    if (router) out.push({ prefixes, file: imports.get(router)! });
  }
  return out;
}

export function routeInventory(): RouteDef[] {
  const routes: RouteDef[] = [];
  for (const { prefixes, file } of mounts()) {
    const src = fs.readFileSync(path.join(ROOT, 'routes', `${file}.ts`), 'utf8');
    for (const m of src.matchAll(/\b(?:router|r)\.(get|post|put|patch|delete)\(\s*(\[[^\]]*\]|['"`][^'"`]+['"`])\s*,([^\n]*)/g)) {
      const paths = [...m[2].matchAll(/['"`]([^'"`]+)['"`]/g)].map((x) => x[1]);
      for (const prefix of prefixes) {
        for (const p of paths) {
          const full = (prefix === '/' ? '' : prefix) + (p === '/' ? '' : p);
          routes.push({ method: m[1] as RouteDef['method'], path: full || '/', file, guards: m[3] });
        }
      }
    }
  }
  return routes;
}

/** Replace :params with a syntactically valid ObjectId so routing reaches the guard. */
export function concretePath(p: string): string {
  return p.replace(/:(\w+)\??/g, '65f0a0a0a0a0a0a0a0a0a0a0');
}
