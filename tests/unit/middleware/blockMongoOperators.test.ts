import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { blockMongoOperators } from '../../../src/middleware/blockMongoOperators';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(express.text());
  app.use(blockMongoOperators);
  const reached = jest.fn();
  app.all('/echo', (req, res) => { reached(); res.json({ body: req.body ?? null }); });
  return { app, reached };
}

describe('middleware/blockMongoOperators (CVE-2026-125119 hardening)', () => {
  it.each([
    ['login-style operator object', { email: 'a@b.co', password: { $ne: null } }],
    ['operator in a string field', { email: { $gt: '' }, password: 'x' }],
    ['nested deep inside an object', { selectedSlot: { slotId: { $ne: null } } }],
    ['inside an array', { ids: [{ $in: ['x'] }] }],
    ['$where', { $where: 'sleep(1000)' }],
    ['$regex', { name: { $regex: '.*' } }],
  ])('TC-SEC-OPS-001 @regression JSON body with %s is rejected with 400 and never reaches the handler', async (_n, body) => {
    const { app, reached } = makeApp();
    const res = await request(app).post('/echo').send(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Request contains a field name that is not allowed');
    expect(res.body.field).toMatch(/^body\./);
    expect(reached).not.toHaveBeenCalled();
  });

  it.each([
    ['top level', { name: 'x', __t: 'constructor' }, 'body.__t'],
    ['nested in data', { data: { __t: 'toString' } }, 'body.data.__t'],
    ['inside an array', { items: [{ __t: 'hasOwnProperty' }] }, 'body.items.0.__t'],
  ])('TC-SEC-DISC-001 @regression CVE-2026-125116: a discriminator key "__t" (%s) is rejected with 400', async (_n, body, field) => {
    const { app, reached } = makeApp();
    const res = await request(app).post('/echo').send(body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'Request contains a field name that is not allowed', field });
    expect(reached).not.toHaveBeenCalled();
  });

  it('TC-SEC-DISC-002 @regression CVE-2026-125116: "__t" in the query string is rejected, a value of "__t" is not', async () => {
    const { app } = makeApp();
    expect((await request(app).get('/echo?__t=constructor')).status).toBe(400);
    expect((await request(app).post('/echo').send({ note: '__t' })).status).toBe(200);
  });

  it('TC-SEC-OPS-002 @regression urlencoded bodies are parsed into objects, so email[$ne]=x is rejected too', async () => {
    const { app, reached } = makeApp();
    const res = await request(app).post('/echo').type('form').send('email[$ne]=x&password=y');
    expect(res.status).toBe(400);
    expect(res.body.field).toBe('body.email.$ne');
    expect(reached).not.toHaveBeenCalled();
  });

  it('TC-SEC-OPS-003 @regression a top-level $-prefixed query-string key is rejected', async () => {
    const { app, reached } = makeApp();
    const res = await request(app).get('/echo?$where=1');
    expect(res.status).toBe(400);
    expect(res.body.field).toBe('query.$where');
    expect(reached).not.toHaveBeenCalled();
  });

  it('TC-SEC-OPS-004 @smoke ordinary JSON, form and query requests pass through unchanged', async () => {
    const { app, reached } = makeApp();
    const body = { email: 'a@b.co', password: 'Secret123', tags: ['x', 'y'], nested: { price: '$5.00', note: 'costs $ne' }, 'utm.source': 'ads' };
    const res = await request(app).post('/echo?page=2&status=open,closed').send(body);
    expect(res.status).toBe(200);
    expect(res.body.body).toEqual(body); // "$" inside VALUES and dotted keys are fine; only $-prefixed KEYS are refused
    expect(reached).toHaveBeenCalledTimes(1);
    expect((await request(app).post('/echo').type('form').send('a=1&b[c]=2')).status).toBe(200);
  });

  it('TC-SEC-OPS-005 @smoke text and empty bodies are not inspected', async () => {
    const { app } = makeApp();
    expect((await request(app).post('/echo').type('text/plain').send('{"$ne":1}')).status).toBe(200);
    expect((await request(app).get('/echo')).status).toBe(200);
  });

  it('TC-SEC-OPS-006 @regression a pathologically deep body is refused instead of overflowing the stack', async () => {
    const { app } = makeApp();
    const res = await request(app).post('/echo').type('json').send('{"a":'.repeat(200) + '1' + '}'.repeat(200));
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/too large or too deeply nested/i);
  });
});

describe('blockMongoOperators is mounted on the real app (CVE-2026-125119 hardening)', () => {
  // src/app.ts has no side effects on import (no DB, no listen), so this is the production app.
  let app: any;
  beforeAll(() => { app = require('../../../src/app').default; });

  const id = new mongoose.Types.ObjectId().toString();

  it.each([
    ['POST /api/auth/login', '/api/auth/login', { email: { $gt: '' }, password: 'x' }],
    ['POST /api/auth/forgot-password', '/api/auth/forgot-password', { email: { $ne: null } }],
    ['POST /api/public/forms/:id/submit', `/api/public/forms/${id}/submit`, { data: { f_a: { $ne: null } } }],
    ['POST /api/public/appointment-forms/:id/submit', `/api/public/appointment-forms/${id}/submit`, { data: { f_a: 'x' }, selectedSlot: { source: 'manual', slotId: { $ne: null } } }],
    ['POST /api/public/popup-forms (JSON)', `/api/public/popup-forms/${id}/submit`, { data: { $where: '1' } }],
  ])('TC-SEC-OPS-007 @regression %s refuses operator keys with 400 before any database access', async (_n, url, body) => {
    const res = await request(app).post(url).send(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Request contains a field name that is not allowed');
  });
});
