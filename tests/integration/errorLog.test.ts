/**
 * Every response with status >= 500 must leave an ErrorLog row (inline
 * res.status(500) handlers, thrown errors, 502/503), 4xx must not, and
 * secrets must never reach the table.
 */
import express from 'express';
import request from 'supertest';
import ErrorLog from '../../src/models/ErrorLog';
import { captureServerErrors, errorHandler } from '../../src/middleware/errorLogger';

const app = express();
app.use(captureServerErrors);
app.use(express.json());
app.post('/inline', (_req, res) => {
  try { throw new Error('db exploded'); } catch (err) { console.error('[inline]', err); res.status(500).json({ message: 'Server error' }); }
});
app.get('/thrown', async () => { throw new TypeError('boom'); });
app.get('/bad-gateway', (_req, res) => { res.status(502).json({ message: 'upstream down' }); });
app.get('/not-found', (_req, res) => { res.status(404).json({ message: 'nope' }); });
app.use(errorHandler);

const flush = () => new Promise((r) => setTimeout(r, 150)); // row is written after the response finishes

describe('server error logging', () => {
  beforeEach(() => ErrorLog.deleteMany({}));

  it('TC-ERRLOG-001 @smoke logs an inline res.status(500) with the caught error stack', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app).post('/inline').send({ name: 'x', password: 'hunter2' });
    await flush();
    expect(res.status).toBe(500);
    const [row] = await ErrorLog.find().lean();
    expect(row).toMatchObject({ source: 'http', statusCode: 500, method: 'POST', path: '/inline', message: 'db exploded' });
    expect(row.stack).toContain('db exploded');
    expect(row.requestId).toBe(res.headers['x-request-id']);
  });

  it('TC-ERRLOG-002 @smoke redacts sensitive body fields', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await request(app).post('/inline').send({ name: 'x', password: 'hunter2', otp: '123456' });
    await flush();
    const row: any = await ErrorLog.findOne().lean();
    expect(row.body).toEqual({ name: 'x', password: '[redacted]', otp: '[redacted]' });
  });

  it('TC-ERRLOG-003 @regression logs a thrown async error via the error handler and hides details from the client', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app).get('/thrown');
    await flush();
    expect(res.status).toBe(500);
    expect(res.body.message).toBe('Internal server error');
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
    const row = await ErrorLog.findOne().lean();
    expect(row).toMatchObject({ statusCode: 500, errorName: 'TypeError', message: 'boom' });
  });

  it('TC-ERRLOG-004 @regression logs other 5xx codes, ignores 4xx', async () => {
    await request(app).get('/bad-gateway');
    await request(app).get('/not-found');
    await flush();
    const rows = await ErrorLog.find().lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ statusCode: 502, message: 'upstream down' });
  });
});
