# Popup Forms Module

Implements *Cubigent Popup Forms — Developer Handover* (phases 1–6). A separate product module from Website Forms and Appointment Forms: its own models, routes, runtime and UI. It shares only platform infrastructure: Leads/Deals (CRM), notifications + email pipeline, users/teams, and the permission system.

Lifecycle: **create → design → target → trigger → display → capture → CRM → notify → analyze**.

---

## 1. Where things live

| Layer | Files |
|---|---|
| Rules (pure, unit-tested) | `src/config/popupForms.ts` — enums, defaults, limits, 10 system templates, normalisers, publish validation, page/UTM targeting, submission validation, phone parsing, lead-source mapping |
| Models | `src/models/PopupForm.ts`, `PopupTemplate.ts`, `PopupCampaign.ts`, `PopupSubmission.ts`, `PopupEvent.ts`, `PopupPublishment.ts`, `PopupSettings.ts`, `PopupAuditLog.ts` |
| Services | `src/services/popupFormService.ts` (settings/keys, HTML sanitising, serialisers, public config, CRM pipeline, notifications, webhook, CAPTCHA), `src/services/popupAnalyticsService.ts` |
| Admin API | `src/controllers/popupForms.ts`, `popupTemplates.ts`, `popupCampaigns.ts`, `popupSubmissions.ts` → `src/routes/popupForms.ts` |
| Public API | `src/controllers/publicPopupForms.ts` → `src/routes/publicPopupForms.ts` |
| Website runtime | `src/assets/popup/popup.js` (vanilla JS, served by the API) |
| Jobs | `src/jobs/popupCampaigns.ts` (every 10 min: active campaigns past `endAt` → `completed`) |
| Tests | `tests/popupForms.test.ts` |
| Frontend | `src/pages/dashboard/PopupForms/*`, `src/features/auth/popupFormsSlice.js`, `src/services/popupFormsService.js`, `src/pages/public/PopupShare.jsx` |

Touched existing files: `index.ts` (mounts, template seed, job), `config/modules.ts` (`popupForms` module), `config/emailNotifications.ts` (2 categories + 2 email types), `services/emailNotificationService.ts` (popup auto-response), `models/Watch.ts` + `controllers/notification.ts` (`popupForm` module).

## 2. Data model (handover §23 → Mongo)

| Handover table | Implementation | Why |
|---|---|---|
| popup_forms | `PopupForm` | — |
| popup_fields | `PopupForm.fields[]` | Owned by one popup, always read with it |
| popup_display_rules | `PopupForm.displayRules` (trigger + config + priority) | Same |
| popup_targeting_rules | `PopupForm.targeting` (pages, devices, visitor type, UTM) | Same |
| frequency | `PopupForm.frequency` | Stored separately from the trigger, per §11 |
| popup_integrations | `PopupForm.notifications.automation.webhook` + `crm` | Same |
| popup_templates | `PopupTemplate` (system rows have `workspaceId: null`) | Shared across workspaces |
| popup_campaigns | `PopupCampaign` | — |
| popup_campaign_items | `PopupForm.campaignId` | A popup belongs to one campaign, so each submission's campaign is unambiguous |
| popup_submissions | `PopupSubmission` | name/email/phone/company denormalised for search; `fieldsSnapshot` keeps labels as submitted |
| popup_submission_events + popup_analytics_events | `PopupEvent` (one log, `submissionId` on `submitted`) | A submission's lifecycle is the same event stream; one collection serves both views. TTL 400 days |
| popup_publishments | `PopupPublishment` | Version history + restore |
| — | `PopupSettings` | Workspace settings + **public key** (`pk_…`) |
| — | `PopupAuditLog` | §33 audit logging (TTL 1 year) |

**Draft vs live.** Editing never changes what visitors see. Publishing validates, snapshots the config into `PopupForm.publishedConfig` + a `PopupPublishment` row, and bumps `version`. The public API only ever serves `publishedConfig`. Editing a live popup sets `hasUnpublishedChanges`.

Statuses: `draft → published ⇄ paused`, any → `archived`, archived → `draft`.

## 3. Admin API (`/api/popup-forms`, alias `/api/v1/popup-forms`)

All routes: JWT + `requirePermission('popupForms', action)`. Full docs in Swagger (tag *Popup Forms*).

| Method | Route | Permission |
|---|---|---|
| GET | `/meta` — enums, limits, assignees, teams, campaigns, public key | read |
| GET / POST | `/` (filters: `status`, `campaign_id`, `search`, `type`, `sort`, `page`, `limit`) / create (optional `templateId`) | read / write |
| GET / PUT / DELETE | `/:id` (PUT supports `expectedUpdatedAt` → 409 `STALE_WRITE`) | read / update / delete |
| POST | `/:id/duplicate` | write |
| GET | `/:id/validate` — publish checks without publishing | read |
| POST | `/:id/publish` (422 `POPUP_INVALID` + `issues[]`), `/:id/pause`, `/:id/archive`, `/:id/unarchive` | update |
| GET | `/:id/preview` (`?version=published`), `/:id/analytics`, `/:id/versions` | read |
| POST | `/:id/versions/:version/restore` | update |
| GET / POST | `/templates`, `/templates/:id`; PUT / DELETE `/templates/:id` (workspace templates only); POST `/templates/:id/create` | read / write / update / delete |
| GET / POST / PUT / DELETE | `/campaigns`, `/campaigns/:id`; POST `/campaigns/:id/popups`; DELETE `/campaigns/:id/popups/:popupId`; GET `/campaigns/:id/analytics` | read / write / update / delete |
| GET | `/submissions` (filters: popup, campaign, date range, source, UTM source, device, CRM status, search) · `/submissions/:id` (with journey events) | read |
| POST | `/submissions/export` (CSV, UTF-8 BOM, formula-injection guard, 50k cap) | read |
| POST | `/submissions/bulk-delete` · DELETE `/submissions/:id` | delete |
| POST | `/submissions/bulk-assign`, `/submissions/:id/assign` | update + `leads:update` |
| POST | `/submissions/bulk-tag` | update |
| POST | `/submissions/:id/create-lead` | read + `leads:write` |
| GET | `/analytics` (`popup_id`, `campaign_id`, `start_date`, `end_date`, `device`, `source`, `utm_source`) | read |
| GET / PUT | `/settings` | read / update |
| POST | `/settings/rotate-key` | owner/Admin |
| GET | `/audit-log` | owner/Admin |

**Permissions (§21).** The workspace uses module × {read, write, update, delete}, so the handover's list maps onto module `popupForms`: view / submissions.view / submissions.export / analytics.view → **read**; create → **write**; edit / publish / pause / settings.manage → **update**; delete → **delete**. Owners and Admin-level members always pass. Changing custom HTML, CAPTCHA keys, IP storage or allowed domains additionally needs owner/Admin.

> Existing roles get `popupForms` with everything **off** (normal behaviour for a new module). Grant it in Roles & Permissions for members who should use it.

## 4. Public API & runtime (`/api/public/popup-forms`, alias `/api/v1/public/popup-forms`)

Mounted **before helmet** (the script is loaded cross-origin) with open CORS; per-workspace allowed domains are enforced in the controller.

| Method | Route | Notes |
|---|---|---|
| GET | `/popup.js` | The runtime |
| GET | `/config?key=&url=&device=` | Live popups (published, campaign active + in window), pre-filtered by page/device. Public fields only |
| GET | `/share/:slug` | One published popup (share page, QR, `?cubigent_popup=`) |
| POST | `/:popupId/events` | `viewed`, `engaged`, `form_started`, `field_interaction`, `closed`, `abandoned` (single or `{events:[…]}`; accepts `text/plain` for `sendBeacon`). `submitted` is **server-side only** |
| POST | `/:popupId/submit` | See security below |

**Install (once per site):**
```html
<script src="https://<api>/api/public/popup-forms/popup.js" data-key="pk_…" async></script>
```
Trigger button: `<button data-cubigent-popup="<slug>">…</button>` or `CubigentPopups.open('<slug>')`. Force-open: `?cubigent_popup=<slug>`. Share page: `<app>/p/<slug>`.

**Runtime.** Renders in a Shadow DOM (host-site CSS can't touch it, including inherited text properties). Evaluates page/device/visitor/UTM targeting, frequency (every visit / session / day / week / once per visitor / after X visits, stop after submit, cooldown after close), and triggers (page load, time delay, scroll depth, exit intent with a mobile fallback, button click, element click). One popup at a time, highest priority first. Tracks events, submits with a per-display idempotency id, honeypot, elapsed time and optional CAPTCHA token. Keyboard accessible (Esc, focus trap, focus moves to the dialog, not a field). The dashboard preview uses the same script, so preview = production.

**Tracking modes.** Event tracking on: every event is sent with visitor/page/UTM details and logged. Event tracking off (Settings): the runtime sends only the event type, so card counters still move but nothing about the visitor is sent or logged, and the server skips the `submitted` log row too. Do Not Track respected and the visitor has DNT on: nothing is sent. Conversion rates are capped at 100% because a submission whose view went unrecorded (ad blocker, DNT) can otherwise push the ratio past it.

**Submit security (§33):** workspace public key; allowed-domains origin check; per-IP rate limit (global backstop + workspace setting); bot UA / honeypot / too-fast checks (silently accepted, nothing stored, audit-logged); Turnstile/reCAPTCHA verification when enabled; payload shape + per-field validation (required, email, phone, URL, options, country, min/max, regex, blocked email domains); consent; duplicate protection (idempotency id + 10-min content hash); input sanitisation (control chars stripped, unknown keys dropped); IP stored only as a salted hash unless the workspace opts in; custom HTML sanitised at save.

## 5. Submission pipeline (§32)

Validate → store → `submitted` event + counter → **CRM** (inline) → respond → notifications, auto-response, webhook (async).

**CRM.** There is no standalone Contacts module yet, so "contact" = matching an existing Lead by email, then phone.
- Contact: *create* (always new) / *update* (existing only; else `no_match`) / *create or update*.
- Lead: create or not (not = existing matches are still updated).
- Existing leads are filled in, never overwritten; tags merged; activity entry added.
- Assignment: owner / specific user / team (round robin inside a Department) / round robin across managers / the workspace auto-assign rule.
- Pipeline: Leads (chosen status) or Deals (also creates a Deal at the chosen stage).
- Tags: configured + `Popup: <name>` + `Campaign: <name>`.
- Field → CRM mapping per field. Phones are parsed to national number + country.
- Lead source from UTM/referrer (or fixed).
- Follow-up automation sets `followUpDate` (shows in Follow-up Manager).

**Notifications.** In-app via `createActivityNotification` (module `popupForm`) to workspace admins, the assignee and selected teams; emailed through the existing email pipeline (category *Popup Forms*). Auto-response to the visitor uses the popup's subject/body (category *Popup Forms — auto-response*, charged to email credits). Webhook: POST JSON with `X-Cubigent-Signature: sha256=<HMAC>`.

## 6. Analytics (§19)

KPIs: views, interactions, form starts, submissions, conversion, engagement, abandonment, close rate. Funnel viewed → engaged → form started → submitted. Daily series and breakdowns by popup, campaign, page, device, browser, traffic source, UTM source, UTM campaign, and new vs returning. Every breakdown is a single `$group` over fields stamped at write time (`dateKey` in IST, `referrerHost`, `pagePath`).

## 7. Deviations from the handover (deliberate)

- Base path is `/api/popup-forms` (repo convention); `/api/v1/...` is mounted as an alias so both work.
- The granular permissions are mapped onto module CRUD (above), not stored as new permission strings.
- One campaign per popup (`campaignId`) instead of a many-to-many items table.
- Submission events and analytics events share one collection.
- Images and background images are URLs: the S3 bucket is private with 10-minute signed links, which can't be embedded on public sites.
- Phase 7 (A/B testing, personalisation, advanced automation) is not built.

## 8. Testing

- `npm test` — `tests/popupForms.test.ts` (time-delay rules, publish validation, targeting, submission validation, phone parsing, lead source, origin checks, HTML sanitising, public-config leak check, campaign windows, templates).
- Frontend: `src/features/auth/popupFormsSlice.test.js`, `src/pages/dashboard/PopupForms/popupShared.test.js`.
- Verified end-to-end against a running API and a separate test website (headless Chromium): all trigger types, targeting, frequency, submit → lead, tracking, dashboard screens.
