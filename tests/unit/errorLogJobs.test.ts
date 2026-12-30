/**
 * Cron / interval job failures are written to the ErrorLog collection:
 * thrown errors, errors a job swallows with console.error, fire-and-forget
 * continuations, a per-run cap, and cron.schedule() auto-wrapping.
 */
import mongoose from 'mongoose';
const rows: any[] = [];
jest.mock('../../src/models/ErrorLog', () => ({ __esModule: true, default: { create: async (d: any) => { rows.push(d); } } }));
Object.defineProperty(mongoose.connection, 'readyState', { value: 1 });
import cron from 'node-cron';
import { installCronLogging, withJobLogging } from '../../src/services/errorLogService';
import { startAutoCheckoutJob } from '../../src/jobs/autoCheckout';

const wait = (ms = 50) => new Promise((r) => setTimeout(r, ms));
// Silence console.error once, BEFORE the service patches it (re-spying per test would replace the patched function).
beforeAll(() => { jest.spyOn(console, 'error').mockImplementation(() => {}); });
beforeEach(() => { rows.length = 0; });

describe('job error logging', () => {
  it('TC-ERRLOG-020 @smoke logs an error the job swallowed with console.error', async () => {
    await withJobLogging('t1', async () => { try { throw new Error('swallowed'); } catch (e) { console.error('[t1]', e); } })();
    await wait();
    expect(rows.map((r) => [r.source, r.jobName, r.message])).toEqual([['job', 't1', 'swallowed']]);
  });

  it('TC-ERRLOG-021 @smoke logs a thrown error once and does not rethrow', async () => {
    await expect(withJobLogging('t2', async () => { throw new Error('thrown'); })()).resolves.toBeUndefined();
    await wait();
    expect(rows).toHaveLength(1);
    expect(rows[0].jobName).toBe('t2');
  });

  it('TC-ERRLOG-022 @regression logs errors from fire-and-forget work started by the job', async () => {
    await withJobLogging('t3', () => { void (async () => { await wait(); console.error('late', new Error('late')); })(); })();
    await wait(150);
    expect(rows.map((r) => r.message)).toEqual(['late']);
  });

  it('TC-ERRLOG-023 @regression caps rows per run', async () => {
    await withJobLogging('t4', async () => { for (let i = 0; i < 20; i++) console.error('x', new Error('e' + i)); })();
    await wait();
    expect(rows).toHaveLength(5);
  });

  it('TC-ERRLOG-024 @regression installCronLogging wraps cron.schedule and names the job after its file', async () => {
    const original = (cron as any).schedule;
    let cb: any;
    (cron as any).schedule = jest.fn((_expr: string, fn: any) => { cb = fn; return {} as any; });
    (cron as any).__errorLogInstalled = false;
    try {
      installCronLogging();
      const Attendance = require('../../src/models/Attendance').default;
      jest.spyOn(Attendance, 'find').mockRejectedValue(new Error('mongo down'));
      startAutoCheckoutJob();
      await cb();
      await wait();
      expect(rows[0]).toMatchObject({ source: 'job', jobName: 'autoCheckout@59 23 * * *', message: 'mongo down' });
    } finally {
      (cron as any).schedule = original;
      (cron as any).__errorLogInstalled = false;
    }
  });
});
