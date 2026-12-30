// CRM Automation & Engagement worker.
//  - every AUTOMATION_TICK_SECONDS (15s): runs due workflow executions and one batch of each sending campaign
//  - every 5 minutes: scans for time-based triggers (no activity, follow-up due/overdue, …)
// All claims are atomic leases in MongoDB, so several instances are safe; a tick never overlaps the previous one.
import { processDueExecutions } from '../services/automation/engine';
import { processCampaignTick } from '../services/automation/campaignService';
import { scanTimeTriggers } from '../services/automation/scanner';
import { withJobLogging } from '../services/errorLogService';

let busy = false; let scanning = false;

export function startAutomationWorker(): void {
  if (process.env.AUTOMATION_WORKER_DISABLED === 'true') { console.log('[automation] worker disabled (AUTOMATION_WORKER_DISABLED=true)'); return; }
  const every = Math.max(5, Number(process.env.AUTOMATION_TICK_SECONDS) || 15) * 1000;
  const tick = async () => {
    if (busy) return; busy = true;
    try { await withJobLogging('automation-tick', async () => { await processDueExecutions(); await processCampaignTick(); })(); }
    catch (e) { console.error('[automation] tick failed', e); }
    finally { busy = false; }
  };
  const scan = async () => {
    if (scanning) return; scanning = true;
    try { await withJobLogging('automation-scan', async () => { await scanTimeTriggers(); })(); }
    catch (e) { console.error('[automation] scan failed', e); }
    finally { scanning = false; }
  };
  setInterval(tick, every).unref();
  setInterval(scan, 5 * 60_000).unref();
  setTimeout(scan, 30_000).unref();
  console.log(`[automation] worker started (tick ${every / 1000}s, scan 5m)`);
}
