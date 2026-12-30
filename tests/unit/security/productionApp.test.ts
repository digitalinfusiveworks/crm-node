import request from 'supertest';

/**
 * src/app.ts is the production app (src/index.ts only boots it), so these checks
 * run the real app with production settings.
 */
// Loading the whole app (80+ route modules) is slow on a cold start or a synced/slow disk, and a test that
// times out also triggers afterEach, which would reset the environment mid-request and give a misleading 302.
jest.setTimeout(60_000);

// The docs check runs on every request, so the environment must stay set while the
// requests run - it is restored in afterEach, not right after loading.
let restore: Array<() => void> = [];
afterEach(() => { restore.forEach((fn) => fn()); restore = []; });

function loadApp(env: Record<string, string | undefined>) {
  Object.keys(env).forEach((k) => {
    const before = process.env[k];
    restore.push(() => (before === undefined ? delete process.env[k] : (process.env[k] = before)));
    if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
  });
  let app: any;
  jest.isolateModules(() => {
    app = require('../../../src/app').default;
  });
  return app;
}

describe('the production app (src/app.ts)', () => {
  it('TC-SEC-APP-004 @regression hides the API docs in production, and "/" is a bare status', async () => {
    const app = loadApp({ NODE_ENV: 'production', ENABLE_API_DOCS: undefined });
    expect((await request(app).get('/api-docs/')).status).toBe(404);
    const root = await request(app).get('/');
    expect(root.status).toBe(200);
    expect(root.body).toEqual({ status: 'ok' });
  });

  it('TC-SEC-APP-005 @regression serves the API docs in production only when ENABLE_API_DOCS=true', async () => {
    const app = loadApp({ NODE_ENV: 'production', ENABLE_API_DOCS: 'true' });
    expect((await request(app).get('/api-docs/')).status).toBe(200);
    expect((await request(app).get('/')).headers.location).toBe('/api-docs');
  });

  it('TC-SEC-APP-006 @regression refuses a Mongo-operator login payload before it reaches the route', async () => {
    const app = loadApp({ NODE_ENV: 'production', ENABLE_API_DOCS: undefined });
    const res = await request(app).post('/api/auth/login').send({ email: 'a@b.co', password: { $ne: null } });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/field name that is not allowed/);
  });
});