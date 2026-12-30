/** routes/superadminEmailSafety — how a SuperAdmin manages the blocked words. */
let doc: any = null; let role = 'superadmin';
jest.mock('../../../src/models/EmailContentFilter', () => ({ __esModule: true, default: {
  findOne: () => ({ lean: async () => doc }), updateOne: async (_f: any, u: any) => { doc = { ...doc, ...u.$set }; },
} }));
jest.mock('../../../src/models/EmailSuppression', () => ({ __esModule: true, default: {} }));
jest.mock('../../../src/middleware/auth', () => ({ requireSuperAdmin: (req: any, res: any, next: any) => { if (role !== 'superadmin') { res.status(403).end(); return; } req.userId = 'admin1'; next(); } }));

import express from 'express';
import request from 'supertest';
import routes from '../../../src/routes/superadminEmailSafety';
import { DEFAULT_BLOCKED_WORDS, findBlockedWord } from '../../../src/services/emailContentFilter';

const app = express(); app.use(express.json()); app.use('/s', routes);

describe('superadmin email safety', () => {
  beforeEach(() => { doc = null; role = 'superadmin'; });

  it('TC-UNIT-EMAILA-001 shows the starting list; other users are refused', async () => {
    expect((await request(app).get('/s/words')).body).toEqual({ enabled: true, words: DEFAULT_BLOCKED_WORDS });
    role = 'owner';
    for (const r of [request(app).get('/s/words'), request(app).post('/s/words/add').send({ words: ['x1'] })]) expect((await r).status).toBe(403);
    expect(doc).toBeNull();
  });

  it('TC-UNIT-EMAILA-002 adding keeps the existing words, saves who did it and works at once', async () => {
    const r = await request(app).post('/s/words/add').send({ words: ['Lottery Winner', 'scam*'] });
    expect(r.body.words).toEqual([...DEFAULT_BLOCKED_WORDS, 'lottery winner', 'scam*']);
    expect(doc.updatedBy).toBe('admin1');
    expect(findBlockedWord('You are a LOTTERY winner')).toBe('lottery winner');
  });

  it('TC-UNIT-EMAILA-003 removing one word leaves the rest', async () => {
    doc = { enabled: true, words: ['one', 'two'] };
    expect((await request(app).post('/s/words/remove').send({ word: 'ONE' })).body.words).toEqual(['two']);
    expect((await request(app).post('/s/words/remove').send({ word: 'one' })).status).toBe(400);
  });

  it('TC-UNIT-EMAILA-004 bad input changes nothing', async () => {
    doc = { enabled: true, words: ['one'] };
    for (const body of [{}, { words: [] }, { words: ['a'] }, { words: 'x' }, { words: [5] }]) expect((await request(app).post('/s/words/add').send(body)).status).toBe(400);
    expect((await request(app).put('/s/words').send({ enabled: 'no' })).status).toBe(400);
    expect(doc.words).toEqual(['one']);
  });

  it('TC-UNIT-EMAILA-005 the filter can be switched off without losing the words, and tested', async () => {
    doc = { enabled: true, words: ['one'] };
    expect((await request(app).post('/s/words/test').send({ text: 'nothing' })).body).toEqual({ blocked: false, word: null });
    expect((await request(app).put('/s/words').send({ enabled: false })).body).toEqual({ enabled: false, words: ['one'] });
    expect(findBlockedWord('one')).toBeNull();
  });
});
