import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { apiDocsEnabled } from '../src/config/swagger';

function run(mw: any, req: any) {
  const res: any = new EventEmitter();
  res.statusCode = 200; res.headers = {}; res.body = null; let nexted = false;
  res.setHeader = (k: string, v: any) => { res.headers[k] = v; };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  mw(req, res, () => { nexted = true; });
  return { res, nexted };
}

// The real route stack for POST /api/auth/register: [ipLimiter, accountLimiter, handler].
function registerStack(): any[] {
  const router = require('../src/routes/auth').default;
  const layer = router.stack.find((l: any) => l.route?.path === '/register' && l.route.methods.post);
  assert.ok(layer, 'POST /register is routed');
  return layer.route.stack.map((l: any) => l.handle);
}

test('sign-up is rate limited before the handler: two limiters, then register', () => {
  const stack = registerStack();
  assert.equal(stack.length, 3);
});

test('one network cannot create more than 10 accounts an hour', () => {
  const [ipLimiter] = registerStack();
  const ip = '9.9.9.9';
  for (let i = 0; i < 10; i++) assert.equal(run(ipLimiter, { ip, body: { email: `u${i}@x.test` } }).nexted, true);
  const blocked = run(ipLimiter, { ip, body: { email: 'u11@x.test' } });
  assert.equal(blocked.nexted, false);
  assert.equal(blocked.res.statusCode, 429);
  assert.equal(run(ipLimiter, { ip: '8.8.8.8', body: { email: 'other@x.test' } }).nexted, true, 'another network is unaffected');
});

test('one email address cannot be hit more than 5 times an hour, from any IP, any letter case', () => {
  const [, accountLimiter] = registerStack();
  for (let i = 0; i < 5; i++) assert.equal(run(accountLimiter, { ip: `7.7.7.${i}`, body: { email: i % 2 ? 'Victim@X.test' : 'victim@x.test' } }).nexted, true);
  const blocked = run(accountLimiter, { ip: '7.7.7.99', body: { email: ' VICTIM@x.test ' } });
  assert.equal(blocked.nexted, false);
  assert.equal(blocked.res.statusCode, 429);
});

test('API docs: on in dev, off in production unless ENABLE_API_DOCS=true', () => {
  assert.equal(apiDocsEnabled({ NODE_ENV: 'development' } as any), true);
  assert.equal(apiDocsEnabled({} as any), true);
  assert.equal(apiDocsEnabled({ NODE_ENV: 'production' } as any), false);
  assert.equal(apiDocsEnabled({ NODE_ENV: 'production', ENABLE_API_DOCS: 'false' } as any), false);
  assert.equal(apiDocsEnabled({ NODE_ENV: 'production', ENABLE_API_DOCS: 'true' } as any), true);
  assert.equal(apiDocsEnabled({ NODE_ENV: 'production', ENABLE_API_DOCS: 'TRUE' } as any), true);
});
