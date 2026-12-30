/** routes/publicAutomation — the one-click request a mail provider sends, and its rate limit. */
const upsert = jest.fn(async (..._a: any[]) => ({}));
jest.mock('../../../src/models/AutomationSuppression', () => ({ __esModule: true, default: { updateOne: (...a: any[]) => upsert(...a) } }));

import express from 'express';
import request from 'supertest';
import { signUnsub } from '../../../src/services/automation/rules';

const WS = '65f0000000000000000000aa';
const link = (e: string) => `/u/unsubscribe?t=${encodeURIComponent(signUnsub({ w: WS, e, l: null }, String(process.env.JWT_SECRET || 'dev-secret')))}`;

describe('one-click unsubscribe', () => {
  const saved = { off: process.env.RATE_LIMITS_OFF, store: process.env.RATE_LIMIT_STORE };
  let app: express.Express;
  beforeEach(() => {
    delete process.env.RATE_LIMITS_OFF; process.env.RATE_LIMIT_STORE = 'memory';
    upsert.mockClear();
    app = express();
    jest.isolateModules(() => { app.use('/u', require('../../../src/routes/publicAutomation').default); });
  });
  afterAll(() => {
    for (const [k, v] of [['RATE_LIMITS_OFF', saved.off], ['RATE_LIMIT_STORE', saved.store]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('TC-UNIT-EMAILU-001 the provider POST unsubscribes at once; opening the link does not', async () => {
    expect((await request(app).get(link('a@b.co'))).status).toBe(200);
    expect(upsert).not.toHaveBeenCalled();
    const r = await request(app).post(link('a@b.co')).type('form').send('List-Unsubscribe=One-Click');
    expect(r.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith({ workspaceId: WS, channel: 'email', address: 'a@b.co' }, expect.objectContaining({ $setOnInsert: expect.objectContaining({ reason: 'unsubscribe' }) }), { upsert: true });
  });

  it('TC-UNIT-EMAILU-002 many different people from one mail server are all unsubscribed', async () => {
    for (let i = 0; i < 60; i++) expect((await request(app).post(link(`p${i}@b.co`))).status).toBe(200);
    expect(upsert).toHaveBeenCalledTimes(60);
  });

  it('TC-UNIT-EMAILU-003 guessing links is still limited, and writes nothing', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 35; i++) codes.push((await request(app).post(`/u/unsubscribe?t=guess${i}.x`)).status);
    expect(codes.slice(0, 30).every((c) => c === 400)).toBe(true);
    expect(codes.slice(30).every((c) => c === 429)).toBe(true);
    expect(upsert).not.toHaveBeenCalled();
  });
});
