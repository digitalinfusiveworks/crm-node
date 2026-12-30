#!/usr/bin/env node
/**
 * Marketing smoke test for a deployed environment (staging first, then production after a release). Repeatable, read-mostly, and it
 * cleans up after itself. Needs Node 18+ (global fetch) and no packages.
 *
 *   API_BASE_URL=https://api.staging.example.com SMOKE_TOKEN=<JWT of a workspace owner> node scripts/marketingSmoke.js
 *   # optional: METRICS_TOKEN=<MARKETING_METRICS_TOKEN> to also check the monitoring endpoint
 *
 * What it does with SMOKE_TOKEN's workspace: reads capabilities/overview/integrations, then (only if the sandbox is enabled) adds a
 * sandbox account, creates a draft titled "[SMOKE] …", validates it, deletes it and disconnects the sandbox account. It never
 * publishes, schedules, messages anyone or connects a real account. Exit code 0 = all checks passed (skips are not failures).
 */
const BASE = (process.env.API_BASE_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.SMOKE_TOKEN || '';
const METRICS = process.env.METRICS_TOKEN || '';
if (!BASE || !TOKEN) { console.error('Set API_BASE_URL and SMOKE_TOKEN.'); process.exit(2); }
const M = `${BASE}/api/v1/marketing`;
const results = [];
const record = (name, status, detail = '') => { results.push({ name, status }); console.log(`${status === 'PASS' ? '✓' : status === 'SKIP' ? '-' : '✗'} ${status.padEnd(4)} ${name}${detail ? ` — ${detail}` : ''}`); };
const call = async (method, url, { body, headers = {}, auth = true } = {}) => {
  const res = await fetch(url, { method, headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}), ...headers }, body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined, signal: AbortSignal.timeout(20_000) });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
};
const check = async (name, fn) => { try { const d = await fn(); record(name, d === 'skip' ? 'SKIP' : 'PASS', typeof d === 'string' && d !== 'skip' ? d : ''); } catch (e) { record(name, 'FAIL', String(e.message || e).slice(0, 200)); } };
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

(async () => {
  let caps = null; let sandboxConnection = null; let draft = null;
  await check('capabilities answers and the token key is configured', async () => { const r = await call('GET', `${M}/capabilities`); must(r.status === 200, `HTTP ${r.status}`); caps = r.json.data; must(caps.features.tokenEncryption !== false, 'TOKEN_ENCRYPTION_KEY is not set: accounts cannot be connected safely'); return `${caps.connections.length} connected account(s)`; });
  await check('overview answers with a request id', async () => { const r = await call('GET', `${M}/overview`); must(r.status === 200, `HTTP ${r.status}`); must(r.json?.meta?.requestId, 'no requestId in the response'); });
  await check('integrations directory lists every provider with a reason when unavailable', async () => { const r = await call('GET', `${M}/integrations`); must(r.status === 200, `HTTP ${r.status}`); const d = r.json.data.directory; must(d.length >= 6, `only ${d.length} entries`); for (const e of d) must(e.available || e.reason, `${e.family} is unavailable without a reason`); return d.map((e) => `${e.family}:${e.available ? 'on' : 'off'}`).join(' '); });
  await check('no token, no data', async () => { const r = await call('GET', `${M}/overview`, { auth: false }); must(r.status === 401, `expected 401, got ${r.status}`); });
  await check('an unsigned webhook is rejected', async () => { const r = await call('POST', `${BASE}/api/v1/webhooks/meta`, { auth: false, body: '{"object":"page","entry":[]}' }); must(r.status === 401 || r.status === 403, `expected 401/403, got ${r.status}`); });
  await check('sandbox round trip: connect, draft, validate, delete, disconnect', async () => {
    if (!caps?.features?.sandbox) return 'skip';
    try {
      const c = await call('POST', `${M}/connections/sandbox/oauth/start`, { body: {} }); must(c.status === 201, `connect: HTTP ${c.status} ${c.text.slice(0, 100)}`); sandboxConnection = c.json.data.connections[0].id;
      const p = await call('POST', `${M}/posts`, { body: { title: '[SMOKE] release check', contentType: 'text', targets: [{ connectionId: sandboxConnection, caption: 'Release smoke test. Never published.' }] } }); must(p.status === 201, `draft: HTTP ${p.status}`); draft = p.json.data.id;
      const v = await call('POST', `${M}/posts/${draft}/validate`); must(v.status === 200 && v.json.data.valid === true, `validate: ${v.text.slice(0, 120)}`);
    } finally {
      if (draft) await call('DELETE', `${M}/posts/${draft}`).catch(() => null);
      if (sandboxConnection) await call('DELETE', `${M}/connections/${sandboxConnection}?confirm=true`).catch(() => null);
    }
  });
  await check('monitoring endpoint (needs METRICS_TOKEN)', async () => { if (!METRICS) return 'skip'; const r = await call('GET', `${M}/metrics`, { auth: false, headers: { Authorization: `Bearer ${METRICS}` } }); must(r.status === 200, `HTTP ${r.status}`); must(/# TYPE marketing_publish_jobs gauge/.test(r.text), 'unexpected body'); const age = /marketing_publish_oldest_due_seconds (\d+)/.exec(r.text)?.[1]; return `oldest due post waiting ${age ?? '?'} s`; });
  const failed = results.filter((r) => r.status === 'FAIL').length;
  console.log(`\n${results.length - failed - results.filter((r) => r.status === 'SKIP').length} passed, ${failed} failed, ${results.filter((r) => r.status === 'SKIP').length} skipped`);
  process.exit(failed ? 1 : 0);
})();
