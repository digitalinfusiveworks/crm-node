# Cubigent Marketing module

Social publishing, unified inbox, WhatsApp campaigns, audiences, automation, AI Studio and analytics.
Backend `/api/v1/marketing/*` (Swagger-documented, one entry per route). Frontend `/dashboard/marketing/*` (15 screens).

**Start with:** `Documents/marketing/BACKLOG_AUDIT.md` (all 146 stories: done / not verified live / partial / needs people) and `RUNBOOK.md`.
Other documents in `Documents/marketing/`: `PROVIDER_READINESS.md`, `STATE_MACHINES.md`, `DATA_CLASSIFICATION.md`, `PRIVACY_AND_POLICY_REVIEW.md`, `RELEASE_CHECKLIST.md`.

## What is real, and what is not
| Area | State |
|---|---|
| Publishing (approvals, scheduling, queue, retries, dead-letter, uncertain outcomes, attempt details), inbox + comments (SLA stats, safe retry), WhatsApp campaigns (consent, opt-out, delivery tracking), audiences (rules + chosen people, import, refresh, export/erase), campaigns, automation (tested-before-published, safeguards, post-failed trigger), AI Studio, analytics, settings, audit, media library, retention jobs, metrics | Built and covered by automated tests on a real MongoDB and the real app |
| **Meta (Facebook/Instagram) + WhatsApp** | Built to Meta's documentation; tested with scripted responses. **Never run against live Meta.** |
| **LinkedIn (text), X (text), YouTube (video), TikTok (video ≤ 64 MB), Google Analytics (read-only)** | Built to each provider's documentation; tested with scripted responses; **off by default; never run against the live services.** Need the provider's approval first — see `PROVIDER_READINESS.md` |
| Sandbox | Nothing leaves the system; labelled everywhere; off in production unless `MARKETING_SANDBOX_ENABLED=true` |

## Architecture in one page
**Tenancy** — the workspace is the owner's User id from the verified token; no route accepts a workspace id; another workspace's resource is a 404. An automated sweep attacks every id-taking route as a second workspace (`marketingIsolation.test.ts`).
**Queues without Redis** — rows are claimed with an atomic lease (`findOneAndUpdate`), so several instances are safe and a crashed worker's job is reclaimed when its lease lapses.
**Never publish twice** — an attempt row is written before the provider call; a provider-side handle (e.g. an Instagram container id) is saved the moment it exists; an outcome that may have reached the platform is **uncertain** and is decided by a person, never retried automatically. Idempotency keys make double clicks and retries safe (the ledger is updated before the response is sent).
**Consent** — a contact is never consent. Eligibility needs a recorded opt-in covering the template, no later opt-out, a valid number and the frequency cap; consent is re-read for every recipient at send time; STOP is immediate; an opt-out is reversed only by an explicit, evidenced opt-in; a person erased from Marketing keeps only an opt-out suppression record.
**Credentials** — provider tokens are AES-256-GCM encrypted with their own key (`TOKEN_ENCRYPTION_KEY`, rotatable), bound to the connection, never returned or logged; short-lived tokens (X ~2 h, Google ~1 h) are refreshed on use and by an hourly sweep that refreshes *before* it expires anything. Disconnect does not call the provider's revoke (on Meta that would break every Page on the same login).
**AI** — a text generator with no tools or credentials; untrusted text is delimited; output is a draft a person must review; prompts are versioned and never stored; the monthly quota is atomic.
**Analytics** — no fabricated numbers: no data is `null` with a reason; incomparable metrics are never summed.

## Permissions
`marketing` · `marketingInbox` · `marketingWhatsapp` · `marketingAutomation` · `marketingAi` · `marketingApprovals` · `marketingSettings`. Owner and Admin-level members pass everything. Approving needs a different person than the author, unless owner/Admin. Erasing a contact needs `marketing:delete`.

## Environment
```
TOKEN_ENCRYPTION_KEY=            # 32+ random chars; required in production before connecting any account
META_APP_ID= META_APP_SECRET= META_WEBHOOK_VERIFY_TOKEN= META_GRAPH_API_VERSION=v21.0
API_BASE_URL=https://api.example.com     APP_BASE_URL=https://crm.example.com
MARKETING_PROVIDER_{LINKEDIN,X,TIKTOK,YOUTUBE,GOOGLE_ANALYTICS}=true   # plus each provider's credentials (PROVIDER_READINESS.md)
LINKEDIN_CLIENT_ID/SECRET  X_CLIENT_ID/SECRET  TIKTOK_CLIENT_KEY/SECRET  TIKTOK_APP_AUDITED  GOOGLE_CLIENT_ID/SECRET
MARKETING_AI_PROVIDER=claude|openai  ANTHROPIC_API_KEY=  OPENAI_API_KEY=  MARKETING_AI_MODEL=
MARKETING_RL_{GENERAL,AI,SEND,TEST,OAUTH,IMPORT,EXPORT}=   # per-user rate limits (defaults 600/20/60/10/30/20/10)
MARKETING_METRICS_TOKEN=         # turns on GET /api/v1/marketing/metrics (Prometheus text), Bearer-protected
MARKETING_SANDBOX_ENABLED=       # leave unset/false in production
MARKETING_JOBS_DISABLED=true     # switch the workers off on one instance
```

## Tests
- Backend (Jest): `tests/unit/marketing/*` (rules, providers, docs-match-registry) and `tests/integration/marketing*.test.ts` (publishing, engagement, API through the real `app.ts`, settings/media/scheduler, gaps, provider flows, isolation + secrets sweeps, release: demo seed + performance). Run: `npx jest --selectProjects unit integration tests/unit/marketing tests/integration/marketing`.
- End to end (Playwright, real server): `npx playwright test e2e/api/marketing.spec.ts`.
- Frontend (vitest): `npx vitest run src/pages/dashboard/marketing src/services/marketingService.test.js` — includes an axe-core accessibility sweep.
- Smoke test for a deployed environment: `node scripts/marketingSmoke.js`. Demo data: `npx ts-node scripts/seedMarketingDemo.ts --email=…`.

## Known limits
No provider has been verified live. LinkedIn/X post text only; TikTok ≤ 64 MB and private until audited; YouTube/TikTok processing after upload is not observed. Per-post platform metrics are not synced (account-level insights are). Uploaded media is not virus-scanned. The automation editor is form-based, not a canvas. Colour contrast and real-browser keyboard/screen-reader testing were not run.
