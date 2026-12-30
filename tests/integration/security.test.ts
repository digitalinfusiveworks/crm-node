/**
 * Cross-cutting HTTP behaviour: security headers, CORS policy, auth guard on
 * every protected module, and tolerance of malformed input.
 */
import jwt from 'jsonwebtoken';
import { api, as } from '../helpers/api';
import { configuredOrigins } from '../../src/app';
import { createOwner } from '../helpers/factories';

describe('Platform security & HTTP conventions', () => {
  it('TC-SEC-001 sets helmet security headers', async () => {
    const res = await api().get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('TC-SEC-002a the default CORS allow-list is the Cubigent site + apps and the KeywordsFly CRM + admin apps', () => {
    expect(configuredOrigins).toEqual([
      'https://cubigent.com', 'https://www.cubigent.com', 'https://apps.cubigent.com', 'https://admin.cubigent.com',
      'https://crm.keywordsfly.com', 'https://admin.keywordsfly.com',
    ]);
  });

  it.each([...configuredOrigins, 'http://localhost:4200', 'http://127.0.0.1:3000'])(
    'TC-SEC-002 CORS allows %s', async (origin) => {
      const res = await api().options('/api/auth/login').set('Origin', origin).set('Access-Control-Request-Method', 'POST');
      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe(origin);
      expect(res.headers['access-control-allow-credentials']).toBe('true');
    },
  );

  it('TC-SEC-003 CORS rejects an unknown origin', async () => {
    const res = await api().get('/health').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.status).toBe(403); // middleware/errorLogger.ts turns the cors() error into a 403
  });

  it('TC-SEC-004 answers Private Network Access preflights', async () => {
    const res = await api().options('/api/auth/login')
      .set('Origin', 'http://localhost:4200')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Private-Network', 'true');
    expect(res.headers['access-control-allow-private-network']).toBe('true');
  });

  it('TC-SEC-005 / redirects to Swagger UI, which is served', async () => {
    const res = await api().get('/');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/api-docs');
    expect((await api().get('/api-docs/')).status).toBe(200);
  });

  it.each([
    ['get', '/api/auth/me'], ['get', '/api/team'], ['get', '/api/roles'], ['get', '/api/shifts'],
    ['patch', '/api/attendance/checkin'], ['get', '/api/leaves/types'], ['get', '/api/policies'],
    ['get', '/api/support-tickets'], ['get', '/api/hire-services'], ['get', '/api/leads'], ['get', '/api/deals'],
    ['get', '/api/clients'], ['get', '/api/files'], ['get', '/api/catalog/services'], ['get', '/api/quotations'],
    ['get', '/api/invoices'], ['get', '/api/forms'], ['get', '/api/appointment-forms'], ['get', '/api/search?q=ab'],
    ['get', '/api/notifications'], ['get', '/api/superadmin/workspaces'], ['get', '/api/blog/admin'],
    ['get', '/api/glossary/admin'], ['get', '/api/internal-links/rules'], ['get', '/api/contact-inquiries/admin'],
    ['get', '/api/demo-requests/admin'], ['get', '/api/superadmin/notifications'],
  ] as const)('TC-SEC-006 %s %s rejects anonymous requests with 401', async (method, url) => {
    const res = await (api() as any)[method](url);
    expect(res.status).toBe(401);
  });

  it('TC-SEC-007 a token signed with an algorithm/secret other than the server\'s is rejected', async () => {
    const owner = await createOwner();
    const forged = jwt.sign({ id: owner.id, accountType: 'superadmin' }, 'guessed-secret');
    expect((await as(forged).get('/api/superadmin/me')).status).toBe(401);
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ id: owner.id, accountType: 'superadmin' })).toString('base64url')}.`;
    expect((await as(none).get('/api/superadmin/me')).status).toBe(401);
  });

  it('TC-SEC-008 malformed JSON bodies get a 400, not a crash', async () => {
    const res = await api().post('/api/auth/login').set('Content-Type', 'application/json').send('{"email": ');
    expect(res.status).toBe(400);
  });

  it('TC-SEC-009 NoSQL-injection style payloads do not authenticate', async () => {
    const owner = await createOwner();
    const res = await api().post('/api/auth/login').send({ email: owner.email, password: { $ne: null } });
    expect(res.status).not.toBe(200);
    const res2 = await api().post('/api/auth/login').send({ email: { $gt: '' }, password: 'x' });
    expect(res2.status).not.toBe(200);
  });

  it('TC-SEC-010 unknown routes return 404', async () => {
    expect((await api().get('/api/does-not-exist')).status).toBe(404);
  });
});
