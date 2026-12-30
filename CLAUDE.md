# KeywordsFly CRM — Backend


## Project Overview
A SaaS CRM for managing teams, leads, and other modules. Built to be sold in the market.

## Tech Stack
- **Runtime:** Node.js + TypeScript
- **Framework:** Express v5
- **Database:** MongoDB via Mongoose (hosted on MongoDB Atlas)
- **Auth:** JWT (bcryptjs for hashing, jsonwebtoken for signing)
- **Docs:** Swagger UI via swagger-ui-express + swagger-jsdoc
- **Middleware:** helmet, cors, morgan, dotenv

## Project Structure
```
src/
  config/
    db.ts          # MongoDB connection via Mongoose
    swagger.ts     # OpenAPI 3.0 spec config (scans src/routes/*.ts)
  models/
    User.ts        # Mongoose User schema
  routes/
    auth.ts        # Registration & onboarding endpoints (with JSDoc)
  app.ts           # Express app (middleware + route mounts) — imported by tests
  index.ts         # Process entry: DB connect, seeds, cron jobs, listen
```

## Environment Variables
See `.env.example` for the full list. Key vars:
- `MONGO_URI` — MongoDB Atlas connection string (cloud-hosted, free M0 cluster on AWS)
- `PORT` — defaults to 8000 (port 5000 is taken by macOS AirPlay)
- `CLIENT_URL` — frontend origin for CORS
- `JWT_SECRET` / `JWT_EXPIRES_IN` — used in auth routes
- `AWS_REGION` / `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_S3_BUCKET` / `AWS_S3_MAX_UPLOAD_MB` — used by `src/services/s3Service.ts`
- `PAYMENTS_MODE` / `ENFORCE_PLAN_LIMITS` / `RAZORPAY_*` / `CASHFREE_*` / `PAYPAL_*` / `BILLING_*` / `PRICING_PUBLIC_RATE_LIMIT` — SaaS billing (see `.env.example`)
- `BREVO_SMTP_HOST` / `BREVO_SMTP_PORT` / `BREVO_SMTP_LOGIN` / `BREVO_SMTP_KEY` / `EMAIL_FROM_ADDRESS` / `EMAIL_FROM_NAME` — used by `src/services/emailService.ts`

## MongoDB
- Cluster: `keywordsflycrm` on MongoDB Atlas (AWS)
- Database name: `keywordsfly-crm`
- Connection is established in `src/config/db.ts` and called in `index.ts` before the server starts
- If connection fails, process exits with code 1

## Dev Commands
```bash
npm run dev    # ts-node with nodemon (watches src/)
npm run build  # tsc compile to dist/
npm start      # run compiled dist/index.js
npm test       # node:test suites + Jest unit/integration (see TESTING.md)
npm run test:e2e  # Playwright API journeys against an in-memory server
```

## Testing
See **TESTING.md** for the full guide; the case catalogue is `tests/TEST_CASES.md` (`npm run test:catalog`).
- `src/app.ts` builds and exports the Express app; `src/index.ts` only connects to Mongo, seeds, starts jobs and listens. Register new routes in `app.ts`.
- Jest (`@swc/jest`) + Supertest + mongodb-memory-server: unit tests in `tests/unit/`, integration tests in `tests/integration/`. The original node:test suites in `tests/*.test.ts` run via `npm run test:node`.
- Playwright API e2e in `e2e/api/`; `e2e/server.ts` boots the app with `ALLOW_DEV_OTP=true` (every OTP is `123456`).
- Every Jest/Playwright title starts with `TC-<MODULE>-<NNN>` and is tagged `@smoke` or `@regression`. Known bugs are `it.failing` tests: remove `.failing` once the bug is fixed.
- `tests/integration/routeInventory.test.ts` requires every non-public route to return 401 anonymously. Add deliberately public routes to its `PUBLIC` list.

## Swagger
- UI available at: `http://localhost:8000/api-docs` (port = `PORT`). **Not served when `NODE_ENV=production`** unless `ENABLE_API_DOCS=true` (`apiDocsEnabled()` in `config/swagger.ts`); the `/` redirect to it becomes a bare `{ status: "ok" }` then.
- Config: `src/config/swagger.ts`
- Docs are generated from `@swagger` JSDoc comments in route files
- To document a new route: add `@swagger` JSDoc block above the handler (see auth.ts for examples)
- JWT auth is supported — click "Authorize" in the UI and paste the Bearer token

## Current Status
- [x] Express server with middleware (helmet, cors, morgan)
- [x] MongoDB Atlas connection configured
- [x] Health check endpoint: GET /health
- [x] Auth module — complete (10 endpoints)
- [x] Email Service (Brevo SMTP) — OTP verification/reset emails, welcome email on verify
- [x] Team module — invite, list, update, delete
- [x] Modules module — CRUD
- [x] Swagger UI at /api-docs
- [x] Roles module — per-workspace roles & permissions
- [x] Shifts & Attendance modules
- [x] Leave module — types, requests, balances, auto-deduction
- [x] Policy module — categories, acknowledgment tracking
- [x] Support Tickets module — SuperAdmin auth, ticket CRUD, two-way comments
- [x] Leads module — CRUD, scoring, spam, assign, convert-to-deal
- [x] Deals module — pipeline stages, spam
- [x] Global Search — GET /api/search across Lead/Deal/SupportTicket
- [x] Workspace Currency — default INR, owner-only update
- [x] Work From Home (WFH) module — requests, settings, `wfh` attendance status
- [x] Client Directory — core client record carrying the same profile cards as Lead/Deal; created manually or by **Convert to client** on a Won deal (no longer auto-created)
- [x] File Storage (S3) — generic presigned-URL upload/download service, not yet wired into any specific module's UI
- [x] Email Notifications — owner on/off settings per module, editable templates, workspace email credits, outbox queue + worker, submitter confirmations for website/appointment forms
- [ ] Client Directory — Billing Details, Projects, Quotations, Invoices, Invoice Live Page, Payment Methods/Tracking, Payment Connectors (separate modules, to be built later and connected via `clientId`)
- [x] Projects module — project workspaces, board columns, members, milestones, archive/restore/trash
- [x] Tasks module — tasks, subtasks, TaskLink, related CRM records, quick-add
- [x] Boards & backlog — Kanban + Scrum, swimlanes, WIP limits, ranked cursor-paged backlog, sprint planning with computed capacity
- [x] Sprints — start/complete/scope, burndown with a scope line, velocity, retrospective
- [x] Time tracking — timer + manual, timesheet grid, submit/approve, utilisation vs Attendance
- [x] Comments — shared polymorphic service with server-side mention validation
- [x] Attachments — task/project/comment files on the existing S3 service, storage quota, orphan reaper
- [x] Exports — CSV for tasks, projects, time logs, timesheet, gantt, files
- [x] Saved views — per-person stored filter sets for the board, backlog, list, gantt and My Tasks; shared per project; per-person defaults
- [x] Field Sales maps — customer pin (`addressGeo`), live GPS trail (`FieldVisitPing`, `/visits/:id/track`), check-in geofence; see `Documents/FIELD_SALES_MAPS.md`
- [x] Popup Forms — builder, templates, display/audience rules, campaigns, submissions → CRM, notifications, analytics, website runtime (see below)
- [x] SaaS Billing v2 — tier + modules, own monthly engine (mandates) + prepaid 12/24/36, coupons, transactional finalisation, webhook queue, stored invoice PDFs, refund requests (backend only; enforcement OFF until ENFORCE_PLAN_LIMITS=true; frontend checkout not built)
- [x] Pricing v3 — seats + modules + usage tier (Base ₹0), public "Build your plan" calculator API, saved configurations, sales requests, GST by buyer country, user-chosen currency, strict module lock (backend only — see BILLING_V3_PRICING.md)
- [x] Coupons — SuperAdmin-managed one-time codes (prepaid / monthly / both, once per workspace), atomic usage holds, discount on GST invoices, SuperAdmin API (backend only; CRM-Admin + checkout UI handed over in `HANDOVER_coupons.md`)
- [x] Site directory — public `GET /api/public/sitemap` feeding the website's `/sitemap` page (pages, free tools, blogs, glossary by category; see `docs/SEO_VISIBILITY.md`)
- [ ] Contact module

## CRM Automation — recipes and starter templates
- `src/services/automation/recipes.ts` — ready-made workflows (30, in 5 categories). Every email step names a starter template by `templateKey`; WhatsApp steps are optional (they need a Meta-approved template the person picks).
- `src/services/automation/starterTemplates.ts` — the built-in email templates. `POST /api/crm-automation/recipes/:key/use` copies the ones a recipe needs into the workspace (`AutomationTemplate.starterKey`, idempotent) and fills in the ids, so the draft validates and can be activated at once. Body: `{ name?, originIds?, sources?, includeWhatsApp? }`; response adds `ready` + `issues`.
- `GET /templates/starter` lists the library; `POST /templates/starter/install` adds all or `{ keys }`.
- Adding a recipe: use only variables from `rules.ts` with inline fallbacks (`{{first_name|there}}`) and run `tests/unit/automationRecipes.test.ts` — it fails unless every recipe validates with WhatsApp steps removed.

### CRM Automation list pagination

The list endpoints (`/workflows`, `/templates`, `/campaigns`, `/suppressions`, `/history`, `/executions`) page by number: send `?page=1&limit=12` and the reply adds `{ page, limit, total, pages }` next to `items`. A page past the end returns the last page. Limits are capped (60; history and runs 100). Without `?page=` the old behaviour remains (whole list up to a cap, history and runs by cursor), so older callers keep working. The helpers live in `services/automation/paging.ts` (`parsePaging`, `paginate`); use them for any new automation list.

## Auth Endpoints
| Method | Route | Auth | Description |
|--------|-------|------|-------------|
| POST | /api/auth/register | — | Step 1: Create account |
| POST | /api/auth/verify-otp | — | Step 2: Verify email (6-digit code emailed on register, valid 10 min) |
| POST | /api/auth/resend-otp | — | Resend a verify-email or reset-password OTP (`purpose` in body) |
| POST | /api/auth/profile/company | JWT | Step 3: Company details |
| POST | /api/auth/profile/business | JWT | Step 4: Business & legal — completes onboarding |
| POST | /api/auth/login | — | Login with email + password, returns JWT |
| GET | /api/auth/me | JWT | Get current user profile |
| POST | /api/auth/forgot-password | — | Request password reset OTP (6-digit code emailed, valid 10 min) |
| POST | /api/auth/reset-password | — | Reset password with OTP + new password |
| POST | /api/auth/change-password | JWT | Change password (requires current password) |
| PUT | /api/auth/settings/currency | JWT (owner) | Update workspace currency |

## Auth Hardening
- **Rate limits** (`middleware/rateLimit.ts`, wired in `routes/auth.ts` and `routes/superadmin.ts`): per-IP *and* per-account (`emailKey`). Login counts failures only (`skipSuccessful`). Login 30/IP + 8/account per 15 min; code checks (verify-otp, reset-password) 30/IP + 10/account per 15 min; code sends (resend-otp, forgot-password) 15/IP + 5/account per hour; **sign-up (`/register`) 10/IP + 5/email per hour** (successful sign-ups count — it creates an account and sends an OTP email); super admin login 20/IP + 5/account per 15 min. In-memory per process — move to Redis if you run several instances. A per-account limit means someone can briefly lock out a known email by failing on purpose; that is the usual trade-off.
- **Startup validation** (`config/envCheck.ts`, called right after dotenv): refuses to start without `MONGO_URI` and `JWT_SECRET`; in production also refuses a JWT_SECRET under 32 characters or a known placeholder (`ALLOW_WEAK_JWT_SECRET=true` downgrades that to a warning — replacing the secret is the real fix, and logs everyone out). Warns if `DOCUMENT_ENCRYPTION_KEY` is unset in production.
- **Identity-document encryption** (`utils/encryption.ts`) has no built-in fallback key: it uses `DOCUMENT_ENCRYPTION_KEY`, else `JWT_SECRET`, else throws. Set a separate `DOCUMENT_ENCRYPTION_KEY` and keep it — changing the key makes existing encrypted numbers unreadable.
- **Seller profile validation** (`utils/sellerProfileValidation.ts`, used by `PUT /api/superadmin/billing/seller-profile`): empty fields are allowed (invoices stay on hold until the required ones are filled) but anything filled in must be right, or the save is refused with `{ message, field }` and nothing is stored. **State code = the 2-digit GST code** (01–38, 97, 99; `6` → `06`), never the state name — invoices compare it with the buyer's to choose CGST+SGST vs IGST, so "Haryana" there would make every sale IGST. It must match the GSTIN's first two digits and the state name. GSTIN 15-char format (no checksum), PAN 10-char, and GSTIN characters 3–12 must equal the PAN; PIN 6 digits (India), SAC 4–8 digits, LUT year `2026-27`, prefixes ≤6 of `[A-Za-z0-9-]`, email/phone shape. Mirrored for instant feedback in crm-admin `utils/invoiceSettings.js`. Tests: `tests/sellerProfileValidation.test.ts`.
- **Sign-up validation** (`utils/registrationValidation.ts`, pure; lists in `config/registrationOptions.ts`): every step checks type, length and shape BEFORE any lookup, and answers `400 { message, field }` (never a 500 or an object MongoDB would read as a query). `register`: name 2–80 letters/spaces/`. ' -`, job title 2–80 (no `<>`), a real email (lower-cased), password 8–72 BYTES with a letter and a number (the same rule on reset-password and change-password), phone length per country, `acceptedTerms: true` (stored as `User.termsAcceptedAt`), and the email must not belong to an owner OR an invited team member (login looks owners up first, so a clash would lock the member out) — one 409 for both. `profile/company`: name 2–120, industry / size from the lists, website optional but a real http(s) address (bare `acme.com` is stored as `https://acme.com`). `profile/business`: legal entity and country from the lists, postal code per country (India 6 digits, US ZIP/ZIP+4, UK and Canada letters allowed, otherwise 2–10 letters/digits), street/city/state/tax id optional but length- and charset-checked. Accounts that predate the lists may save again with their stored industry/size/entity/country unchanged (`keep`); anything new must be listed. `verify-otp` needs a text email and a 6-digit code. The sign-up lists exist in BOTH projects (crm-front `data/crmData.jsx`, `data/profileOptions.js`) — `tests/registrationValidation.test.ts` and crm-front `utils/registrationValidation.test.js` pin the same literals so one side can't drift. Tests: `tests/registrationValidation.test.ts`.
- **Login timing**: an unknown email still performs a bcrypt compare, so response time doesn't reveal which accounts exist.

## Finance Permissions
Every Finance area is permission based (Read / Write / Update / Delete per module); the owner and Admin-access roles always pass. Keys are seeded from `src/config/financeModules.ts` (plus the older `catalog` and `expenses`), and mirrored on the frontend in `crm-front src/data/permissionGroups.js`.

| Key | Gates |
|-----|-------|
| `catalog` | Service Catalog |
| `quotations` | Quotations — Read list/view/PDF · Write create/duplicate · Update edit/send · Delete cancel. *Create invoice* also needs `invoices` Write |
| `invoices` | Invoices — Read · Write create · Update edit/send/record payment · Delete cancel/void/void a payment |
| `financePayments` | All Transactions, Collections, Outstanding, Reminders (Write = send a reminder), receipts |
| `financeRefunds` | Refunds — Read list · Write request · Update approve/reject |
| `expenses` | Own claims (My Expenses, create/edit/submit); also needed to list categories/vendors for the claim form |
| `expenseAll` | Expense dashboard + Read **every** employee's expenses (reads only — never widens edit/delete) |
| `expenseApprovals` | Read queue · Update approve/reject · Write reimbursement actions |
| `expenseSetup` | Expense categories, vendors and policies (Write/Update/Delete; Read lists) |
| `banking` | Bank accounts/statements/transactions/reconciliation. Delete = withdraw a statement, reverse a match, finalize/reopen a period |
| `financeTax` | Tax Management (publish/retire rule = Update; simulator = Read) |
| `financeReports` | Financial reports + exports |
| `financeSettings` | Finance / invoice / payment / currency settings (`PUT /api/finance/configuration`) |

Guards live in `middleware/auth.ts`: `requirePermission`, `requireAnyPermission(...pairs)` and `requireModuleByMethod(module, overrides)` (GET→read, POST→write, PUT/PATCH→update, DELETE→delete). Tests: `tests/unit/finance/financePermissions.test.ts`. Existing non-Admin members have none of the new keys until an owner grants them under Team → member → Permissions → Finance.

## Workspace Currency
Workspace-level setting stored directly on `User` (no separate Workspace collection exists — see Project Structure). `currency` field, enum `CURRENCIES` in `src/models/User.ts` (INR, USD, EUR, GBP, AUD, CAD, SGD, AED, JPY, CNY), defaults to `INR` for every new workspace. Only the workspace owner can change it (`requireOwner` middleware). Returned in `GET /api/auth/me`.

## Support Tickets Module
A ticket-based support system between a workspace owner and the platform super admin (SaaS owner).

- **SuperAdmin** is a separate model/collection from `User` — it's platform staff, not a customer workspace. No public signup; a default account is seeded once from `SUPERADMIN_NAME` / `SUPERADMIN_EMAIL` / `SUPERADMIN_PASSWORD` env vars if the collection is empty (see `src/config/superadmin.ts`).
- JWT `accountType: 'superadmin'` is issued on `/api/superadmin/login`. `requireSuperAdmin` and `requireOwnerOrSuperAdmin` middleware added to `src/middleware/auth.ts`.
- Ticket fields: `subject`, `description`, `category` (free text), `priority` (low/medium/high/urgent), `status` (open → in_progress → resolved → closed).
- Owners can only edit their own ticket's subject/description/category/priority while it's still `open`; only the super admin can change `status`/`assignedTo`.
- Comments: both owner and super admin can post; only the original author can edit/delete their own comment. Deleting a ticket (owner only) cascades its comments.

| Method | Route | Auth | Description |
|--------|-------|------|-------------|
| POST | /api/superadmin/login | — | Super admin login |
| GET | /api/superadmin/me | JWT (superadmin) | Current super admin profile |
| POST | /api/support-tickets | JWT (owner) | Create a ticket |
| GET | /api/support-tickets | JWT (owner/superadmin) | List tickets (own workspace, or all for superadmin) |
| GET | /api/support-tickets/:id | JWT (owner/superadmin) | Get ticket + comment thread |
| PUT | /api/support-tickets/:id | JWT (owner/superadmin) | Update ticket |
| DELETE | /api/support-tickets/:id | JWT (owner) | Delete ticket + its comments |
| POST | /api/support-tickets/:id/comments | JWT (owner/superadmin) | Add comment |
| GET | /api/support-tickets/:id/comments | JWT (owner/superadmin) | List comments |
| PUT | /api/support-tickets/:id/comments/:commentId | JWT (author only) | Edit own comment |
| DELETE | /api/support-tickets/:id/comments/:commentId | JWT (author only) | Delete own comment |

## Work From Home (WFH) Module
Team members can request to work from home; requests go through the same reviewer-assignment pattern as Leave and Attendance Corrections (`reportingManager`, falling back to the workspace owner if none is set).

- **`WFHRequest`** model (`src/models/WFHRequest.ts`) — mirrors `LeaveRequest`: `startDate`/`endDate`/`totalDays` (Mon–Fri working days between them, via the shared `countWorkingDays` helper exported from `src/controllers/leave.ts`), `reason`, `status` (pending/approved/rejected/cancelled), `reviewerId`/`reviewerModel`, `reviewNote`, `reviewedAt`.
- **Workspace settings** live on `User.wfhSettings` (no separate Workspace collection — same pattern as `currency`): `enabled` (default `true`) and `maxDaysPerRequest` (default `5`, admin-configurable between 1–365). **That number is the WFH allowance per calendar MONTH** (the field name dates from when it was a per-request cap — kept so nothing had to be migrated). Returned in `GET /api/auth/me`.
- **Attendance status** — `Attendance.status` (`'present' | 'wfh'`, default `'present'`) is stamped automatically at check-in: if an approved `WFHRequest` covers that day, the new attendance record is created with `status: 'wfh'`. Check-in/checkout still happens as normal on a WFH day — the status is just a label on the same record.
- **`on_leave` is not a stored status** — no Attendance row is created for a day someone's on leave. It's computed at query time from approved `LeaveRequest`s the same way `GET /api/leaves/overview` already does; there was no need to duplicate that into the Attendance table.
- **Visibility**: besides the owner and the assigned reviewer, any team member holding `team:read` permission can also see the full pending queue and full request history for both WFH and Leave (not just requests assigned to them) — see `getPendingWFHRequests` / `getPendingRequests` (leave.ts), and the `requireOwnerOrTeamAccess`-gated `GET /wfh/requests`, `GET /leaves/requests`, `GET /leaves/overview` routes. Approve/reject stays limited to the owner or the specifically assigned reviewer.

| Method | Route | Auth | Description |
|--------|-------|------|-------------|
| GET | /api/attendance/wfh/settings | JWT | Read workspace WFH settings |
| PUT | /api/attendance/wfh/settings | JWT (owner) | Update `enabled` / `maxDaysPerRequest` (1–365) |
| POST | /api/attendance/wfh/request | JWT (member) | Submit a WFH request |
| GET | /api/attendance/wfh/my | JWT (member) | My WFH requests |
| DELETE | /api/attendance/wfh/request/:id | JWT (member) | Cancel a pending request |
| GET | /api/attendance/wfh/pending | JWT | My review queue (or full workspace queue if `team:read`) |
| PATCH | /api/attendance/wfh/:id/approve | JWT (owner/reviewer) | Approve |
| PATCH | /api/attendance/wfh/:id/reject | JWT (owner/reviewer) | Reject |
| GET | /api/attendance/wfh/requests | JWT (owner/`team:read`) | All requests in workspace, paginated |
| GET | /api/attendance/wfh/limits | JWT (owner/Admin) | Every active member with their WFH limit (`customLimit` null = workspace default) |
| PUT | /api/attendance/wfh/limits/:memberId | JWT (owner/Admin) | `{ maxDaysPerRequest: 1–365 \| null }` — set / clear one person's limit |

**Half-day WFH, personal limits and hours owed**

- **Half-day request**: `isHalfDay` + `halfDayPeriod` (`morning` \| `afternoon`), single day, `totalDays` 0.5. A morning and an afternoon request on one date coexist; the same half twice, or a half over a whole-day request, is a 409 (`wfhRequestsConflict`). There is NO "must have worked N hours first" rule — that rule belongs to afternoon half-day *leave* only.
- **Personal allowance**: `TeamMember.wfhMaxDaysPerRequest` (null = workspace default `User.wfhSettings.maxDaysPerRequest`) — also WFH days per month. `GET /wfh/settings` returns the caller's `effectiveMaxDaysPerMonth` (+ the legacy-named `effectiveMaxDaysPerRequest`, same number), `hasCustomLimit` and `monthlyUsage { month, label, used, limit, remaining }` as SIBLINGS of `wfhSettings` (which keeps its shape).
- **Monthly allowance on submit** (`submitWFHRequest`, pure rules in `utils/wfhRules.ts`, usage query in `services/wfhAllowance.ts`): a person can use up to N WFH days per calendar month (IST). Their own PENDING + APPROVED self-requests count (a half-day = 0.5; days counted by their own shift's weekly offs and the holidays); rejected/cancelled don't; **admin-assigned days (`isAssigned`) never count and `assignWFH` is never limited**. There is NO per-request length cap — one request may be as long as the month's remaining days. A request that crosses a month is checked month by month. Overlap (409) is checked before the allowance (400).
- **Hours owed on a WFH day** (`utils/wfhRules.ts › wfhRequiredHours`, looked up by `services/wfhDay.ts`): exactly ONE approved half-day WFH → only `attendanceSettings.minimumHalfDayHours` (default 4h); no WFH, a whole-day WFH, or morning + afternoon together → the full `minimumPresentHours`. Used by BOTH checkout (the `shortfall` object in the response) and `jobs/leaveAutoDeduction.ts`, so what the member is told is what is deducted. Deduction = missing hours ÷ a FULL day, nearest 0.25 (`computeShortfallDeduction`): 2h missing of a 4h half-day = 0.25 day; no attendance at all on a half-day WFH = 0.5, not 1.0. `Attendance.dayStatus` (present/half_day/absent) is NOT changed by this.

**Assigning WFH directly, and days counted by each person's own shift**

- `POST /api/attendance/wfh/assign` (owner/Admin) `{ memberIds[], startDate, endDate?, isHalfDay?, halfDayPeriod?, reason? }` creates one request per person, **already approved** (`isAssigned: true`, reviewer = the assigner). It skips weekly-off days and holidays, ignores the per-request day limit and the "WFH enabled" switch, and never overrides an existing pending/approved request: people who can't be assigned come back in `skipped[]` with a reason (201 if anyone was assigned, 409 if nobody, 400 if nobody chosen works any day in the range). Notice to the person is in-app only (event `assigned` has no email template, so a bulk assign never spends email credits).
- `GET /api/attendance/wfh/calendar[?from&to]` (owner/Admin) feeds the date picker: `today` (server IST), `from`/`to` (default: this IST month → 12 months on), `weeklyOffDays` (workspace default shift), `memberWeeklyOff` (**only** people whose own shift differs: `{ memberId: number[] }`) and `holidays[]`. It uses the same helpers as validation, so the picker never offers a day the server refuses.
- **Each person works their own shift**: `services/weeklyOff.ts › getWeeklyOffDaysByMember` = their `TeamMember.shiftId` shift's days off, else the workspace default (same rule as `resolveShift`, for many people in one query). `getWeeklyOffDaysForMemberIds` is the same for people you only have ids for (it also finds people who have left, so an old request keeps its owner's shift). **WFH and Leave both count by it**: WFH self-requests, assignments and the calendar (`totalDays` can differ person to person — `assigned[].totalDays`), and Leave's apply (`submitLeaveRequest`), one person's history (`getMemberLeaveDetail`), the admin's "used in period" figures (`computeUsageInPeriod`, each requester by their own shift) and the holiday recount (`reconcileLeaveForHoliday` — each request by its owner's shift, so a Saturday holiday refunds a Mon–Sat person but changes nothing for a Mon–Fri one; it no longer gives up early when the date is a workspace weekend). A person with no shift of their own follows the workspace default, as before. Not changed on purpose: a **half-day** leave never checked weekly-offs and still doesn't; **payroll** counts its period's working days from the payroll config's weekends (`payrollRuns.ts`), and the Attendance-settings screen shows the workspace default — both are workspace-level by design. Existing leave requests keep the `totalDays` they were saved with (no migration), so for someone on a longer shift an OLD request recounted from its dates in the history/"used in period" views can show more days than were charged at the time.
- **Today's attendance follows approval**: `services/wfhDay.ts › markTodayAsWfh` switches a day someone already checked in on (`present`) to `wfh` when a request covering today is approved or assigned. Check-in tags `wfh` itself when the request already exists. Only pending requests can be cancelled, so this never needs undoing.

### Owner/Admin WFH and office assignment
- The owner and Admins approve their own WFH requests and saved locations (`services/selfApproval.ts`). The owner can apply too; no monthly limit applies to the owner. The owner's `requestedBy` / `memberId` is the workspace id, not a TeamMember.
- `PUT /api/attendance/wfh/places/:id` edits your own location.
- Offices are `Location` rows with `geo`. An assigned person checks in at that office only; anyone unassigned can use any office (`resolveOffices`).
- `GET|PUT /api/attendance/geofence/assignments[/:memberId]`: reporting manager, owner or Admin assigns the office.

## Permission module keys are compared ignoring case

The `Module` schema lowercases keys (`key: { lowercase: true }`): `salesTargets` is stored and returned as `salestargets` (18 of the seeded keys differ — fieldSales, salesTargets, popupForms, contractsProposals, brandAssets, hireServices, performance*, recruitment*). Roles and team members therefore hold lowercase module names, while routes and the frontend ask for the camelCase ones. **Never compare a permission's `module` with `===`.** Use `utils/permissionKey.ts` (`grants(permissions, module, action)`, `sameModuleKey`) on the backend and `src/utils/permissionKey.js` (`permissionFor`, `grants`) on the frontend. `requirePermission`, `hasModulePermission`, `normalizePermissions` (which also accepts a client's keys in any case and stores the server's spelling) and the sidebar's `useAccessibleModules` all go through them. Guard tests (`tests/unit/guards/permissionKeyCompare.test.ts`, `src/utils/permissionKey.guard.test.js`) fail if an exact comparison creeps back in. Before this fix a non-Admin member granted any of those modules was refused by the API and never saw the menu item.

## Employee Teams

Named groups of employees managed from the Employee Directory. Separate from Department (one per employee) — an employee can be in many teams and a team can span departments. Not related to the `Team`/`TeamMember` invited-users module.

- **Model:** `EmployeeTeam` — `workspaceId`, `name` (≤80, unique per workspace case-insensitively among non-deleted), `description` (≤500), `members[]` (TeamMember ids), `createdBy/createdByModel`, soft delete (`isDeleted`, `deletedAt`).
- **Controller:** `controllers/employeeTeams.ts`. Routes live in `routes/employees.ts` (registered before `/:id`).

| Method | Route | Access | Description |
|---|---|---|---|
| GET | `/api/employees/teams` | `employees:read` | List teams with populated members + `memberCount`. Owner/Admin see all; others only teams they belong to |
| POST | `/api/employees/teams` | Owner/Admin | `{ name, description?, memberIds? }` |
| PUT | `/api/employees/teams/:id` | Owner/Admin | Rename / edit description |
| DELETE | `/api/employees/teams/:id` | Owner/Admin | Soft delete (members unaffected) |
| POST | `/api/employees/teams/:id/members` | Owner/Admin | `{ memberIds }` — `$addToSet`, idempotent |
| DELETE | `/api/employees/teams/:id/members/:memberId` | Owner/Admin | Remove one member |

- Every `memberIds` entry is verified to be a live employee of the same workspace (400 otherwise); duplicate team name → 409.
- `GET /api/employees` accepts `team=<teamId>` (ANDed with visibility tiering) and returns `teams: [{_id, name}]` on every row.
- **Frontend:** Directory → **Teams** button (`TeamsManager` modal), team filter, Teams column. Redux thunks are prefixed `EmployeeTeam` (`fetchEmployeeTeams`, `createEmployeeTeam`, …).
- **Tests:** `tests/employeeTeams.test.ts` (backend), `employeesSlice.test.js` (frontend).

---

## Holidays

Workspace holiday calendar. A holiday is **not a working day**, so leave on it is never wasted. Weekly offs (Sat/Sun…) stay on the Shift; holidays are single dates on top of that.

- **Model:** `Holiday` — `workspaceId`, `date` (IST start-of-day instant), `dateKey` (`YYYY-MM-DD`), `name` (≤100), `description` (≤300), soft delete. One holiday per date per workspace (partial unique index on `workspaceId + dateKey`).
- **Code:** `controllers/holidays.ts`, `routes/holidays.ts`, `services/holidayService.ts` (lookups + leave reconcile), `utils/workingDays.ts` (`countWorkingDays` / `workingDateKeys`, now holiday-aware).

| Method | Route | Access | Description |
|---|---|---|---|
| GET | `/api/holidays?year=2026` or `?from=&to=` | any signed-in workspace user | List holidays (`{ _id, date, weekday, name, description }`) |
| POST | `/api/holidays` | Owner/Admin | `{ date: YYYY-MM-DD, name, description? }` → also returns `leaveAdjustments` |
| PUT | `/api/holidays/:id` | Owner/Admin | Edit date / name / description |
| DELETE | `/api/holidays/:id` | Owner/Admin | Soft delete |

**What a holiday changes**

- **Leave:** `countWorkingDays` skips weekly offs AND holidays, so a holiday inside a leave range is not deducted. A half-day on a holiday, or a range that is only holidays/weekends, is a 400. Also applied to WFH day counts, per-period usage, and the member leave-detail dates.
- **Existing leave (reconcile on add):** pending + approved requests spanning the new holiday are recounted; approved paid leave gets the day back in `LeaveBalance.used`; a request that was only that day is cancelled (refunded if approved); the employee is notified (`module: leaveRequest`, `event: holiday_adjusted`). Weekly-off dates are skipped (never counted).
- **Existing leave (on delete):** only PENDING requests are recounted (days go back up); approved leave is never re-charged retroactively. Moving a holiday's date = delete-old + add-new.
- **Attendance:** day breakdown has a new `holiday` status (+ `holidayName`) that wins over weekly-off/leave and is never scheduled/absent; `GET /api/attendance/team` returns `holiday` and moves non-checkers-in to `offDutyMembers` (absent = 0); `team-range` / `my-range` pass holidays through.
- **Leave overview** (`GET /api/leaves/overview`): returns `holiday` + `dayOff` list; nobody is `absent` on a holiday.
- **Earned-leave auto-deduction cron:** skips a holiday entirely (otherwise everyone would be docked a day).
- **Payroll:** `workingDays` / `proratedDays` exclude holidays, so no loss-of-pay for a day nobody could attend.
- **Frontend:** sidebar HRMS → Attendance & Leave → **Holidays** (`/dashboard/holidays`); holidays are shown on the attendance month calendar (cell tint, tooltip, legend, "Holidays this month"), the day-by-day table (`Holiday · name` pill), a today banner on the attendance screens, and on the Leave form (upcoming strip + "won't be deducted" notice + half-day guard).
- **Tests:** `tests/holidays.test.ts` (backend); `holidaysSlice.test.js`, `Holidays.test.jsx`, `AttendanceHolidays.test.jsx` (frontend).

---

## Client Directory Module
The single record for a company we do business with — the hub that Projects, Billing, Quotations, Invoices, and Payments (separate modules, built later) will reference by `clientId`. This first pass covers only the core client record: basic details, provenance, directory list/search, and activity timeline.

- **`Client`** model (`src/models/Client.ts`) — `companyName` (display, stored as entered) is paired with `companyNameKey` (lowercased, whitespace-collapsed, internal-only) used exclusively for duplicate-company matching. A partial-unique index on `{ workspaceId, companyNameKey }` (scoped to `isDeleted: false`, same pattern as `Role`'s name index) backs up the app-level duplicate check at the DB layer.
- **Profile fields** — besides the company/contact basics, a client carries the same cards as a Lead/Deal: `contactWhatsapp` (+ own `contactWhatsappCountryIso`), `address`, `preferredLanguage`, `department`, `commPrefs`, `socialMedia`, `source`, and `customFields[]` pinned to a card via `section` (primary / contact / organisation / communication / social). Sanitised by `parseClientProfile()` on both POST and PUT; PUT only touches keys present in the body.
- **Provenance** — `sourceLeadId` / `sourceDealId` (both optional) trace a client back to the Lead and/or Won Deal that produced it, so the full lead → deal → client journey is visible from the client record.
- **Convert to client** (replaces the old auto-creation on Won) — marking a deal Won no longer creates a client. The deal drawer shows a **Convert to client** button for Won deals: `GET /api/deals/:id/client-prefill` returns the deal's contact, address, communication preferences, social profiles and custom fields (plus job title / tags / source from the originating lead) in the Add-client form's shape; the form opens prefilled so the person can add the logo, tier and account manager, then submits `POST /api/clients` with `sourceDealId`. Rules (`controllers/clients.ts`): the deal must be Won and visible to the caller (same assignee filter as Deals), and can be converted once — a second attempt is 409 `alreadyConverted`. If a client with the same company name already exists the usual `duplicate: true` prompt comes back, and re-sending with `linkToExisting: true` attaches the deal to that client instead. On success `Deal.clientId` is set and a `converted` entry is added to the deal timeline. Legacy Won deals (client auto-created before this change) are recognised through `Client.sourceDealId`, so they show "View client", not a second Convert. Helpers: `services/dealConversion.ts` (DB) and `services/clientProfile.ts` (pure validation + prefill mapping, covered by `tests/dealToClient.test.ts`).
- **Manual creation** (`POST /api/clients`) — runs the same duplicate check; if a match is found it returns the existing client (`duplicate: true`, HTTP 200) instead of creating, unless `force: true` is passed. Can optionally link an existing Lead via `sourceLeadId` at creation time.
- **Visibility** — unlike Leads/Deals, Client Directory has no assignee-based restriction; any authenticated workspace user (owner or team member) can read/write, scoped only by `workspaceId`. A `clients` key exists in the `Module`/`Permission` system (`src/config/modules.ts`) for future fine-grained gating, but isn't enforced at the route level yet — routes currently use `requireAuth` (create/read/update) and `requireOwner` (delete), matching the Lead/Deal convention.
- **Activity timeline** — `activity[].type` is a free-form string, not a fixed enum (unlike Lead/Deal), specifically so Invoice/Project/Payment modules can log their own activity types later without a schema migration.
- Registered in Global Search (`src/controllers/search.ts`) under `type: 'client'`.
- **Deferred to later modules** (not yet built — will attach to `Client` via `clientId` once they exist): Billing profile (GSTIN, bank/UPI details, payment terms), Projects, Quotations, Invoices, Invoice Live Page, Payment Methods/Tracking, Payment Connectors, recurring invoices, credit notes, revenue reporting.

| Method | Route | Auth | Description |
|--------|-------|------|-------------|
| POST | /api/clients | JWT | Create a client manually (duplicate-checked; `force:true` to override) |
| GET | /api/clients | JWT | List/search directory (`q`, `status`, `industry`, `clientTier`, `accountManagerId`, `sort`) |
| GET | /api/clients/:id | JWT | Get a client + activity timeline |
| PUT | /api/clients/:id | JWT | Update basic details (duplicate-checked if company name changes) |
| PATCH | /api/clients/:id/status | JWT | Change status: Active / Inactive / Churned |
| POST | /api/clients/:id/link-lead | JWT | Link an existing Lead as this client's source |
| POST | /api/clients/:id/activity | JWT | Add a manual note to the timeline |
| POST | /api/clients/:id/comments | JWT | Add a comment |
| PUT | /api/clients/:id/comments/:commentId | JWT (author only) | Edit own comment |
| DELETE | /api/clients/:id/comments/:commentId | JWT (author only) | Delete own comment |
| DELETE | /api/clients/:id | JWT (owner) | Soft-delete a client |

## File Storage (S3) Module
A generic, module-agnostic file upload/download service — the reusable primitive several features assume but never had (the "Change photo" button on Profile, `BlogPost.coverImage.url`, the Form Builder's "File upload" field type). Nothing consumes it yet; that's deliberately a separate follow-up per module. See `S3_STORAGE_PLAN.md` for the full design writeup.

- **Bucket stays fully private** (Block Public Access ON). Every read and write goes through a short-lived presigned URL minted by the backend — no public bucket policy, no CloudFront in this pass.
- **Upload flow**: `POST /api/files/upload-url` validates the file against the target module's MIME/size allow-list (`src/config/fileUploads.ts`), creates a `pending` `FileAsset`, and returns a presigned `PUT` URL. The client uploads the file bytes directly to S3 — Express never sees the body. `POST /api/files/:id/confirm` then `HeadObject`s the object in S3 (never trusts what the client claimed), records the real size/content-type, and flips the record to `confirmed`.
- **`FileAsset`** model (`src/models/FileAsset.ts`) — one record per upload: `workspaceId`, `module` (enum in `src/config/fileUploads.ts` — `avatar`, `companyLogo`, `blogCoverImage`, `supportTicketAttachment`, `clientDocument`, `formSubmissionFile`, `generic`), optional `entityId` (the ticket/client/lead/etc. it belongs to), `bucket`/`key`, `originalName`/`mimeType`/`sizeBytes`, dual-ref `uploadedBy`/`uploadedByModel` (same `User`/`TeamMember` pattern as everywhere else), `status` (`pending` → `confirmed` → `deleted`).
- **`src/services/s3Service.ts`** — the only file that talks to AWS: builds the object key (`{appNamespace}/{workspaceId}/{module}/{entityId|_}/{uuid}-{slugified-name}`), and wraps presigned PUT/GET URL generation, `HeadObject`, and `DeleteObject`. `appNamespace` is a hardcoded `'keywordsfly'` — the `cubigent-s3` bucket is shared AWS infrastructure across products in this account, so every key this service writes lives under its own top-level prefix and can't collide with another product (e.g. Cubigent) writing to the same bucket. Credentials come from the SDK's default provider chain (reads `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/`AWS_REGION` from env today; swapping to an instance/task IAM role later needs no code change here).
- **Downloads** are never a stored URL — `GET /api/files/:id/url` mints a fresh presigned `GET` URL (10 min TTL) on demand, scoped to the caller's `workspaceId`.
- Quotation/Invoice PDFs are unaffected — they're still rendered by `pdfkit` and streamed straight to the response (`streamCommercialDocumentPdf` in `src/utils/pdfDocument.ts`), never touching S3.

| Method | Route | Auth | Description |
|--------|-------|------|-------------|
| POST | /api/files/upload-url | JWT | Validate + issue a presigned PUT URL, create a `pending` FileAsset |
| POST | /api/files/:id/confirm | JWT | Verify the object landed in S3, flip to `confirmed` |
| GET | /api/files?module=&entityId= | JWT | List confirmed files, optionally filtered |
| GET | /api/files/:id/url | JWT | Fresh presigned GET URL for a confirmed file |
| DELETE | /api/files/:id | JWT | Delete the S3 object, mark the record `deleted` |

## Email Service (Brevo SMTP)
Transactional email — OTP codes and the post-verification welcome email. (Workspace notification emails are a separate pipeline — see **Email Notifications** below.)

- **`src/services/emailService.ts`** — OTP + welcome emails; sends immediately through `src/services/emailProvider.ts` (the only file that talks to Brevo) and writes a log row to `EmailOutbox` (OTP bodies redacted, never charged). Sends over SMTP via `nodemailer` (not the Brevo HTTP API), using an app password/SMTP key, not the account login password. The transporter is created lazily on first send (not at import time) so the server still boots without `BREVO_SMTP_*`/`EMAIL_FROM_ADDRESS` set — only the send itself fails, the same tolerance `s3Service.ts` gets for AWS.
- **`sendOtpEmail(to, otp, purpose, minutesValid)`** — shared by both OTP flows (`purpose: 'verify-email' | 'reset-password'`); swaps subject/intro copy per purpose.
- **`sendWelcomeEmail(to, name)`** — sent once, from `verifyOtp()`, right after the code checks out — that's the actual "account confirmed" moment, not `register()` (email isn't verified yet at that point).
- **OTP generation/expiry** lives in `src/utils/otp.ts` (`generateOtp()`, `otpExpiryDate()`, `OTP_EXPIRY_MINUTES = 10`), not in the email service — that file only renders and sends, it doesn't decide policy.
- **Storage** — `User.otp` (`code`/`expiresAt`/`purpose`/`attempts`/`issuedAt`): one code per user, single-use, purpose-scoped. `code` is an **HMAC-SHA256 hash** (`hashOtp`, keyed by `OTP_PEPPER` or `JWT_SECRET`), never the code itself; the plain code exists only to be emailed (and is never logged in production). A plain-text code issued before the hashing change still validates for its 10-minute life.
- **Brute-force safety** — `services/otpService.ts › consumeOtpAttempt()` counts the attempt in ONE atomic update *before* comparing (so parallel guesses can't race past the limit): `OTP_MAX_ATTEMPTS` (5) wrong guesses destroy the code. Every failure (unknown email, wrong/expired code, out of attempts) returns the same 400, so nothing reveals whether an account exists. A new code can't be requested within `OTP_RESEND_COOLDOWN_SECONDS` (60) of the last; the response is identical either way.
- **Failure handling** — every send is best-effort (try/catch, logged, never thrown): a Brevo hiccup shouldn't fail `register()`/`verify-otp`/`forgot-password`/`resend-otp` outright.
- **`resendOtp()`** (`POST /api/auth/resend-otp`, body `{ email, purpose }`) — re-issues a fresh code via the same shared `issueOtp()` helper `register()` and `forgotPassword()` use, so all three stay in lockstep. Both purposes now give the **same 200 answer** whether the email is unknown, already verified, inside the cooldown, or really was sent a code (no enumeration).

## Email Notifications
Emails that mirror in-app notifications, plus confirmation emails to people who submit website/appointment forms. Full design + frontend contract: `HANDOVER_email-notifications.md`.

- **Who receives** is never configurable — exactly the recipients the in-app notification already resolved (assignee / reviewer / requester / watchers, minus the actor). Platform rows go to the workspace owner only. Only ACTIVE team members get email.
- **Whether it's sent** — the workspace OWNER toggles one row per module on `GET/PUT /api/email-notifications/settings` (stored on `User.emailNotificationSettings`, a Map keyed by category). Switching a row off stops it for the whole workspace. Locked rows (`subscriptionsPayments`, `accountSecurity`, `serviceStatus`) are always on; `productUpdates` is toggleable.
- **Catalog** — `src/config/emailNotifications.ts`: categories (rows) and email types. `resolveEmailType(module, event)` maps a notification to an email type; **an event not in the catalog sends no email**. When you add a new `createActivityNotification` call that should email, add an entry there.
- **Hook** — `notificationService.createActivityNotification` / `createWorkspaceActivityNotification` call `queueEmailsForNotification()` (fire-and-forget, never throws). SuperAdmin push can opt in with `emailCategory: 'serviceStatus' | 'productUpdates'`.
- **Templates** — `EmailTemplate` (per workspace × email type): plain-text `subject`/`body` with `{{variables}}` + `buttonText` (+ `buttonUrl` for submitter emails only). No row = built-in default. Rendered by `services/emailTemplateRenderer.ts`, which HTML-escapes everything. Platform/system emails aren't editable.
- **Credits** — `EmailCreditAccount` (one per workspace) + `EmailCreditLedger`. 1 recipient = 1 credit for module emails; platform/system emails are free. Reserve on queue → consume on send / release on permanent failure. No credits → row logged as `cancelled`/`insufficient_credits` (hard block). Monthly allowance = `EMAIL_CREDITS_MONTHLY_ALLOCATION` (default 500) until billing exists; periods roll over lazily; top-ups via `POST /api/superadmin/email-credits/:workspaceId/adjust`. Owner gets an alert (in-app + email) at 25/10/5/0% remaining.
- **Queue** — `EmailOutbox` is both queue and log (rendered content stored at enqueue; `dedupeKey` unique = idempotency; TTL 180 days). `src/jobs/emailOutboxWorker.ts` (setInterval, default 15s) claims rows atomically, retries with 1/5/15-min backoff up to `EMAIL_MAX_ATTEMPTS`. `EMAIL_DELIVERY_MODE=log` (default outside production) skips real sending.
- **Submitter confirmations** — `forms.submitPublic` / `appointmentForms.submitPublic` call `queueSubmitterConfirmation()`; sent only if the submission contains an email address (first `email`-type field, else a field labelled "email"). Charged to workspace credits; From name = company name, Reply-To = owner email.

| Method | Route | Auth | Description |
|--------|-------|------|-------------|
| GET | /api/email-notifications/settings | JWT (owner) | Settings rows + on/off |
| PUT | /api/email-notifications/settings | JWT (owner) | `{ categories: { leads: { email: false } } }` |
| GET | /api/email-notifications/templates | JWT (owner) | All editable templates (`?category=`) |
| GET | /api/email-notifications/templates/:emailType | JWT (owner) | One template |
| PUT | /api/email-notifications/templates/:emailType | JWT (owner) | Set template (subject, body, buttonText, buttonUrl) |
| DELETE | /api/email-notifications/templates/:emailType | JWT (owner) | Reset to default |
| POST | /api/email-notifications/templates/:emailType/preview | JWT (owner) | Render draft with sample data |
| GET | /api/email-notifications/credits | JWT (owner) | Balance + this period's usage by category |
| GET | /api/email-notifications/credits/ledger | JWT (owner) | Credit history |
| GET | /api/email-notifications/logs | JWT (owner) | Email log (filters: status, category, emailType, q, from, to) |
| GET | /api/email-notifications/logs/:id | JWT (owner) | One email incl. rendered HTML |
| GET | /api/superadmin/email-credits/:workspaceId | JWT (superadmin) | View a workspace's credits |
| POST | /api/superadmin/email-credits/:workspaceId/adjust | JWT (superadmin) | Top up / correct credits |

## Email Verification (Amazon SES Email Validation)
- Call `verifyEmail(workspaceId, address)` (`services/emailVerificationService.ts`) from server code, or `POST /api/email-verification/verify` `{ email }` from the UI (signed-in owner/member, 30 a minute per workspace). It never throws.
- `status`: AWS verdict HIGH → `deliverable`, MEDIUM → `risky`, LOW → `undeliverable`; `unknown` when switched off, out of credits or AWS failed. **Warn only** (decision): show `warning`, never block saving or one-to-one email.
- Cost: AWS $0.01 per call. Bad syntax, hard-bounced addresses (`EmailSuppression`) and answers cached 30 days (`EmailVerification`, shared across workspaces) are free. A real call takes `EMAIL_VERIFICATION_CREDITS` (default 1) workspace email credits, ledger type `EMAIL_VERIFICATION`.
- Off unless `EMAIL_VERIFICATION_ENABLED=true`; needs IAM `ses:GetEmailAddressInsights`.
- Not called automatically anywhere yet.

## SaaS Billing & Payment Gateways
KeywordsFly / Cubigent charging workspaces. Pricing model: `BILLING_V3_PRICING.md` (current); engine, mandates, prepaid, finalisation: `BILLING_V2_PLAN.md`; `PAYMENT_GATEWAY_PLAN.md` is v1 background. Not to be confused with `Invoice`/`Payment`, which are a workspace's own clients.

- **What's sold (v3)**: SEATS (count × per-seat monthly price, owner counts, min/max in `PricingSettings`) + MODULES (`BillingModule`: crm, marketing, support, projects, **hrms**, finance — flat monthly each, ≥ 1; availability is DB-driven, support ships `coming_soon`) + a usage TIER (`Plan`: **base** ₹0 auto-selected / starter / growth / business — AI + email credits, storage, other quotas; a paid tier adds a flat monthly price). Prepaid = monthly × 12/24/36. **Only the SuperAdmin sets prices** — seat (`PUT /api/superadmin/billing/pricing-settings/seat-prices`), tier (`/plans/:code/prices`, Base refused), module (`/modules/:key/prices`); all versioned, and every change bumps `PricingSettings.pricingVersion` (`YYYY.MM.N`). Nothing is priced until the SuperAdmin sets it (v2 tier prices were retired by the v3 migration). `services/payments/pricing.ts` is the pure quote (itemised SEAT/MODULE/TIER/DISCOUNT/TAX lines); `catalogService.quotePurchase()` validates against the DB. The browser never sends a price.
- **Currency**: customer-chosen until a plan first runs (default: **India → INR, any other country → USD**, from the country entered at registration: billing details, else business country, else signup phone — `suggestedCurrencyFor` in `billingSupport.ts`), then locked on `User.billingCurrency` (set in `refreshBillingCache`). **GST by buyer country** (`gstFor`, India = 18% in any currency, abroad = export), stored as `priceSnapshot.gst`; the finaliser follows what the intent charged.
- **Two billing types** (`Subscription.billingType`):
  - `recurring` (monthly) runs on **our own engine** (`recurringEngine.ts`, `engine: 'ours'`): the gateway only holds a mandate (Razorpay Recurring Payments token / Cashfree ON_DEMAND, ceiling = `BILLING_MANDATE_MULTIPLIER` × monthly total). `chargeScheduler` (15 min) sends the pre-debit notice ≥ 24 h ahead (stores the amount; a different amount → new notice) and charges exactly what is owed with one idempotent intent per sub + debit date + attempt. UPI / Cashfree charges are raised 26 h early (gateway notice). Failure → past_due, retries day 1/3/5, 7-day grace (3 days for a never-paid no-trial plan). PayPal has no merchant-initiated recurring, so USD monthly stays on a PayPal subscription (`engine: 'gateway'`, also all v1 rows).
  - `prepaid` (`prepaidService.ts`): order → verify-order → the finaliser CREATES the subscription. Bought while a paid period runs → `scheduled`, starts at its end (`runActivateScheduled`). Term end → 7-day grace → expired.
- **Trial**: 30 days, monthly only, after the mandate is authorised — the chosen seats + modules with **Base-tier usage**. No trial → access on mandate, first month charged at once; mandate lost before the first payment → cancelled. A purchase must have at least as many seats as people already holding one (`SEATS_BELOW_TEAM_SIZE`).
- **Public calculator** (`/api/v1/pricing`, alias `/api/public/pricing`, no login, before helmet, open CORS, 60 req/min/IP): config, calculate, saved `PricingConfiguration`s (one-time session token, `X-Pricing-Session`), sales requests, analytics events. Logged-in: `/api/billing/configurations/:id` + `/claim`, `/start-trial`, `/checkout`; `POST /api/auth/register` can bind a configuration.
- **Money in = `paymentService.finalizePayment()`, ONE MongoDB transaction** (`tx.ts`; falls back without transactions on a standalone mongod): claim the `BillingPayment` row (unique gateway+payment id) → effect (`paymentEffects.ts`) → GST invoice record (itemised lines when they add up) → coupon redeem → partner event → outbox rows → appliedAt. Captured amount/currency/order/our reference must match the `PaymentIntent` exactly, else `needsReview` + no access + SuperAdmin alert (`POST /api/superadmin/billing/payments/:id/approve-review`). Payments on cancelled/expired checkouts, already-paid periods, cancelled plans, exhausted coupons and unique-index conflicts also go to review. Every attempt (failed too) is a `BillingPayment` with a status.
- **After commit**: `BillingOutbox` (`outbox.ts`, 30 s worker) renders the invoice PDF ONCE to private S3 (`billingInvoice` module key) and notifies the owner. Download = signed URL (`/api/billing/invoices/:id/download`). Invoice `status` issued/void/credited.
- **Affiliate code at purchase** (`purchaseReferralService.ts`): someone who signed up WITHOUT a referral can type an affiliate's code on `/pricing` or `/billing/checkout` (next to the coupon) and that partner earns commission through the normal flow. The code is only *checked* when applied (public `POST /auth/referral-code/validate`); it is sent as `referralCode` on `POST /billing/subscriptions`, `/orders`, `/configurations/:id/start-trial|checkout` and linked by `attachReferralAtPurchase` **before the payment starts**: the partner service ignores a payment for a workspace it doesn't know as referred and never goes back for it. So an invalid code → 422 `REFERRAL_CODE_INVALID`, partner service unreachable → 503 `REFERRAL_UNAVAILABLE` (the customer retries, or removes the code and pays); nothing is saved on a failed attempt, so the retry job can't attribute it later. A LEFTOVER code on a workspace that can't use one (already referred at signup, or already paid = existing customer) is ignored and never blocks a payment. Saved as `User.referral {status:'attributed', entryPoint:'checkout'}`; the partner service gets `entryPoint: 'checkout'` (wording only; rules identical, a locked Partner of Record is never moved). `GET /api/billing/referral` says whether the box should show: `{ canEnterCode }` or `{ canEnterCode:false, reason: ALREADY_REFERRED | ALREADY_CUSTOMER | NOT_AVAILABLE }`. UI: `hooks/useReferralCode.js` + `ReferralField` in `PlanBuilder.jsx`.
- **Usage add-ons (top-ups)** (`addOnService.ts`, `models/UsageAddOn.ts`, `services/addOnUsage.ts`): a one-time pack bought on top of a RUNNING plan (active or trial; not past due / ending). A pack mirrors a paid usage tier (starter / growth / business) — it ADDS that tier's AI credits, emails, storage and WhatsApp to the plan and costs that tier's monthly price from the catalogue (GST by buyer country). The browser sends only `packCode`; the server prices it and starts a `credit_topup` PaymentIntent; `verify-order` + webhooks finalise it like any order. `paymentEffects.creditTopup` (inside the finaliser transaction, idempotent on `UsageAddOn.paymentIntentId`) records the pack for `ADDON_VALID_MONTHS` (1) from payment and credits its emails. **Storage / AI / WhatsApp** are allowances folded into `getEntitlements().limits` while the pack runs (so storage enforcement picks them up); **emails** go to the workspace's `purchasedCredits` once and carry over until used (they are NOT added to `limits.emailCredits`, which sizes the monthly allocation — that would grant them twice). AI and WhatsApp credits are not enforced anywhere yet, so for those a pack only raises the reported allowance. UI: Settings → Billing → Add-ons. **Add-ons earn the affiliate nothing** (decision, `payments/commissionRules.ts`): `finalizePayment` sends no `invoice.paid` for a `credit_topup` payment, gives it payment number 0 (so it does not use up the partner's recurring-payment limit or turn a first plan payment into a "recurring" one), and sends no refund / chargeback message for it. Every other payment kind is unchanged. If you ever want add-ons to earn commission, change `NOT_COMMISSIONABLE` there (and decide whether they should share the plan's payment limit).
- **Invoices — who issues them, and GST on them**: invoices and credit notes are issued by KeywordsFly. The seller block comes from `PlatformBillingProfile` (SuperAdmin → CRM-Admin **Invoice settings**; no invoice is issued until its required fields are filled (legal name, GSTIN, address, city, state, state code, PIN, SAC, signatory — **PAN is optional** and is printed only when set) — `Issue held invoices` there sends the waiting ones) and every line item is prefixed with `invoiceBrand()` (`INVOICE_BRAND_NAME`, default `KeywordsFly`), NOT `productName()` (checkout/emails stay Cubigent). **GST follows the add-on's "Add GST" box**: ticked → 18% (CGST 9 + SGST 9, or IGST 18) on the bill and the PDF; un-ticked → the supply stays DOMESTIC (intra/inter) with zero tax — never "export" — and the PDF is titled `INVOICE`, prints `GST: Excluded` and the note in `GST_EXCLUDED_NOTE`. Only a buyer outside India is an export (LUT wording, LUT required). Refunds/credit notes/disputes use `splitPaid(gross, supplyType, hasGst(payment))` so a GST-free payment never has tax carved out of it. The add-on quote returns `gstExcludedReason` (`not_charged` | `outside_india`). PDFs use the DejaVu fonts (Helvetica has no ₹). `GET /api/billing/invoices/:id/file[?download=1]` streams the PDF behind the Bearer token (stored S3 copy if present, else drawn from the invoice snapshot); `POST /api/billing/payments/:id/invoice` returns `{ invoiceId, number }`, issuing the invoice if it was held back. Tests: `tests/invoiceGst.test.ts`.
- **Webhooks**: `POST /api/webhooks/razorpay` and `/api/webhooks/payments/:gateway` (raw body, before express.json) → verify signature → store the NORMALISED event only (no raw body / PII) as `received` → 200. `webhookQueue.ts` (15 s) claims with a lease, retries with backoff, dead-letters after 10 (alert). SuperAdmin replay re-queues.
- **Entitlements / gate**: `entitlementService` → `{ paid, modules, seats, usageTier, strictModules, features, limits, paidThrough }`. `limits.seats` = seats bought. **Strict module lock**: a paid v3 workspace (subscription has seats) reaches only the modules it bought (Free allowances included) → 403 `MODULE_NOT_IN_PLAN`; v2/legacy plans and Free keep the feature rule (`config/plans.ts › FEATURES`). `planGate` **fails closed** (503); paths are lower-cased. Still a no-op until `ENFORCE_PLAN_LIMITS=true`.
- **v2 subscriptions** (no seat block) keep their price; a modules-only change stays v2, asking for seats / another tier converts to v3.
- **Coupons**: one-time discount codes, managed in CRM-Admin — see the **Coupons** section below. The anonymous calculator only ever reports `COUPON_NOT_APPLICABLE` (no probing which codes exist).
- **Rights**: owner and Admin-access members have identical billing rights (`requireOwnerOrAdminAccess`), audit actor `owner:<id>` / `admin:<id>`. Only the SuperAdmin refunds; owners/Admins file `RefundRequest`s.
- **Jobs** `src/jobs/billingJobs.ts` (table in the file). `BILLING_JOBS_DISABLED=true` to switch off on an instance. Migration on boot: `legacyMigration.ts` (v1 Premium + v2 schema catch-up + `migratePricingV3`: hr→hrms, Base tier order, v2 tier prices retired once).
- **Verify in sandbox before go-live**: Razorpay Recurring Payments must be enabled on the account (tokens, UPI Autopay, eNACH) and the token/`orders?receipt=` field names checked; Cashfree ON_DEMAND inline plan + `/subscriptions/pay`; PayPal events; RBI ₹15k limit. Custom checkout CSP is set where the React app is hosted. GST edge cases (Indian buyer in USD, foreign buyer in INR) to confirm with the CA.

| Method | Route | Auth | Description |
|--------|-------|------|-------------|
| GET | /api/v1/pricing/config | — | Calculator catalogue (seat, modules, tiers + usage, terms, pricing version) |
| POST | /api/v1/pricing/calculate | — | Price seats + modules + tier + term + coupon (itemised) |
| POST/GET/PUT | /api/v1/pricing/configurations(/:id) | — (+ X-Pricing-Session) | Save / read / update a configuration |
| POST | /api/v1/pricing/sales-requests, /events | — | Talk to sales; analytics |
| GET | /api/billing/plans | JWT | Seat price, modules, tiers, terms, trial eligibility, gateways |
| POST | /api/billing/quote | owner/Admin | Server-side itemised price |
| GET | /api/billing/entitlement, /me | JWT | What the workspace can use now |
| GET | /api/billing/current | owner/Admin | Live + scheduled plan, next charge |
| GET | /api/billing/payments | owner/Admin | Every attempt with status |
| GET | /api/billing/payment-methods | owner/Admin | Methods per gateway |
| GET/POST | /api/billing/configurations/:id (+ /claim, /start-trial, /checkout) | owner/Admin | Checkout from a calculator configuration |
| POST | /api/billing/subscriptions, /verify-subscription | owner/Admin | Monthly: mandate (+trial) |
| POST | /api/billing/orders, /verify-order | owner/Admin | Prepaid 12/24/36 (or `type: pay_now`) |
| POST | /api/billing/pay-now | owner/Admin | Pay a past-due monthly plan |
| GET | /api/billing/referral | owner/Admin | May this workspace add an affiliate referral code when buying? |
| GET | /api/billing/addons | owner/Admin | Usage add-ons: packs on sale, can this workspace buy now, packs running |
| POST | /api/billing/addons/orders | owner/Admin | Buy a pack (`{ packCode, gateway? }`) → checkout session; confirm with `verify-order` |
| POST/DELETE | /api/billing/change-plan (+ /preview) | owner/Admin | Seats / modules / tier changes |
| POST | /api/billing/cancel-subscription, /reactivate, /payment-method | owner/Admin | Lifecycle, auto-pay |
| GET/PUT | /api/billing/details | owner/Admin | GST billing details |
| GET | /api/billing/invoices, /invoices/:id/download, /pdf | owner/Admin | Invoices + signed URL |
| POST/GET | /api/billing/refund-requests | owner/Admin | Ask the SuperAdmin for a refund |
| GET | /api/billing/status/:id | owner/Admin | Poll a checkout |
| * | /api/superadmin/billing/* | superadmin | Pricing settings & seat price, pricing versions, plans & tier prices/usage, modules & prices, coupons, sales requests, calculator analytics, refund requests, review queue, reprice, gateways, seller profile, subscriptions, overrides, manual payments, refunds, webhook queue, reports, audit |
| POST | /api/webhooks/razorpay, /api/webhooks/payments/:gateway | signature | Gateway webhooks |

## Offers (discounts) & Card-less Free Trial
- Prices are LIST prices; the customer pays the OFFER price = `round(list × (1 − itemPct) × (1 − termPct))` (`offerPrice` in `services/payments/pricing.ts`). Item discounts: `PricingSettings.seatDiscountPercent`, `BillingModule.discountPercent`, `Plan.discountPercent`. Term discounts + badges: `PricingSettings.termOffers[{termMonths 1|12|24|36, discountPercent, badge}]`. All default to 0 (nothing changes until set in the admin panel).
- Offer prices are what goes into quotes and snapshots (invoices, mandates, proration all see the paid price). List prices are display-only fields: `listMonthlyMinor`, `listGrossMinor`, `offerSavingsMinor`, `offPercent`, per-line `listAmountMinor`/`offPercent`.
- Usage tiers are free-form: `PlanTier = string`, codes match `TIER_CODE_RE`, `free`/`enterprise` are reserved (`isSellableTier`). SuperAdmin: `POST /plans` (create; usage + prices + discount + trialDays), `DELETE /plans/:code` (built-ins refused; a bought tier is hidden instead). Every change bumps the pricing version.
- Free trial is card-less: `trialService.startFreeTrial` creates a `trialing` Subscription (`cardlessTrial: true`, `gateway: 'manual'`, no mandate) for `Plan.trialDays` (default 30). Entry points: `POST /api/billing/configurations/:id/start-free-trial` (the plan saved on /pricing, called after register + login) and `POST /api/billing/free-trial`. Jobs: `runCardlessTrialExpiry` (hourly), `runCardlessTrialNotices` (daily). Billing watchdogs skip these subscriptions. Add-ons are blocked (`TRIAL_RUNNING`) until a plan is bought.
- Buying during the trial: prepaid replaces the trial; monthly books a `scheduled` subscription that starts now and activates as soon as the mandate is authorised. PayPal monthly (no recurring) is refused over a trial (`GATEWAY_NOT_AVAILABLE`).
- `GET /api/billing/me` returns `trial {startsAt, endsAt, cardless, daysTotal, daysLeft}` for every workspace user while trialing.
- Customer-facing quote copy says "tax"; legal invoices keep GST wording.
- Tests: `tests/offers.test.ts` (pure); `tests/integration/offersAndTrial.test.ts` (needs MongoDB).

## Coupons
One-time discount codes the SuperAdmin creates (CRM-Admin, Billing → Coupons) and any workspace can apply when it buys a plan. Full design: `COUPONS_PLAN.md`. Frontend contract for both CRM-Admin and CRM-Frontend: `HANDOVER_coupons.md`.

- **Rules**: `appliesTo` prepaid / monthly / both · percent (1–100) or fixed (minor units, one currency) · off the total **before GST** · **once per workspace** (partial unique index `coupon_once_per_workspace`) · one coupon per purchase, never on plan changes, add-ons, pay-now or prorations. Prepaid: discounts that purchase's whole total. Monthly: discounts **one charge — the first paid month** (day 31 after a trial); a ₹0 month advances the period with no debit, so a 100% monthly coupon = "first month free" (prepaid totals under ₹1 are refused — `AMOUNT_TOO_SMALL`). PayPal monthly refuses coupons. No targeting by tier / module / workspace — deliberately.
- **Usage cap is enforced BEFORE payment.** `reserveCoupon()` takes a use atomically (`Coupon.heldCount`, conditional on `redemptionCount + heldCount < maxRedemptions`); `redeemCoupon()` moves it held → used inside the `finalizePayment` transaction; `releaseCoupon(id, reason)` gives it back (abandoned / failed / replaced checkout, cancelled plan, stale > 48 h, SuperAdmin). Always release with a reason — the SuperAdmin redemption history shows it. `recountCoupon()` rebuilds both counters from the rows.
- **Terms freeze on first reservation**: code / type / value / currency / appliesTo → 409 `COUPON_TERMS_LOCKED`; description, isActive, dates and `maxRedemptions` (≥ uses taken) stay editable. Deactivating or expiring a coupon never takes a held use away — a monthly plan waiting for its first charge still gets the discount.
- **Pure rules** in `services/payments/couponRules.ts` (validation, state, label, guess guard) — `tests/coupons.test.ts`. The DB half of that file only runs with `COUPON_TEST_MONGO_URI` set to a throwaway database.
- **Guessing guard**: 10 unknown codes / 10 min / workspace, then 429 `COUPON_RATE_LIMITED` (`retryAfterSeconds`). In-memory, per process.
- **Invoices**: `BillingPayment.discountMinor / couponCode / couponRedemptionId`, and `BillingInvoice.discountMinor / couponCode`. Two line shapes: **itemised** (pricing v3 — seats, each module, the tier, then a NEGATIVE `Less: coupon CODE` line; used whenever those lines add up to the taxable value) or **one line** that keeps the TAXABLE amount and carries `grossMinor`, `discountMinor`, `discountLabel` (prorations, legacy). The PDF prints price → "Less: coupon CODE" → taxable → GST either way. Don't add `invoice.discountMinor` again on top of the lines.
- **Referral commission** follows the money actually received: each payment's `invoice.paid` partner event carries `netAmount` = taxable value **after** the discount, so only the discounted payment pays less commission; later payments are full price. A fully discounted (₹0) first month sends `subscription.created` from `advanceWithoutCharge()` (no payment will ever be the "first paid" one) and no `invoice.paid`. Referral codes and coupons are independent — a workspace can use both.

| Method | Route | Auth | Description |
|--------|-------|------|-------------|
| POST | /api/billing/quote | JWT (billing admin) | `couponCode` → quote with `discountMinor` + `coupon { code, description, label, appliesTo, discountMinor, oneTime }` |
| POST | /api/billing/subscriptions, /orders | JWT (billing admin) | `couponCode` reserves a use |
| GET | /api/superadmin/billing/coupons | superadmin | `q`, `state` (active / inactive / scheduled / expired / exhausted), `appliesTo`, `type`, paging; each with `state`, `label`, `remaining`, `termsLocked`, `totals[]` |
| POST | /api/superadmin/billing/coupons | superadmin | Create (400 `INVALID_COUPON` with `field`, 409 `COUPON_EXISTS`) |
| GET | /api/superadmin/billing/coupons/check-code?code= | superadmin | `{ available }` |
| GET/PUT/DELETE | /api/superadmin/billing/coupons/:id | superadmin | Detail + counts · edit (terms lock) · delete only if never reserved (409 `COUPON_HAS_HISTORY`) |
| GET | /api/superadmin/billing/coupons/:id/redemptions | superadmin | `status`, paging, `format=csv` |
| POST | /api/superadmin/billing/coupons/redemptions/:redemptionId/release | superadmin | Give a held use back (`reason`) |
| POST | /api/superadmin/billing/coupons/:id/recount | superadmin | Rebuild counters |

## Global Search
One search bar across CRM record modules, deliberately excluding team members.

- `src/controllers/search.ts` holds a `SEARCH_MODULES` registry — each entry maps a module to its Mongoose model, the fields to regex-match, and how to shape a result. To add a new searchable module (e.g. Contact, Task) once it exists, append one entry to that array; no other file changes.
- Currently registered: **Lead** (name, email, company, phone, title), **Deal** (dealName, company, contactName, contactEmail), **SupportTicket** (subject, description, category), **Client** (companyName, contactName, contactEmail).
- Team/User records are intentionally never included.
- Case-insensitive regex match, scoped to `workspaceId`, results merged and sorted by most recently updated across modules.

| Method | Route | Auth | Description |
|--------|-------|------|-------------|
| GET | /api/search?q=&types=&limit= | JWT (owner/member) | Search across leads, deals, and tickets from one bar. `types` optionally restricts to a comma-separated subset (e.g. `lead,deal`). |

## Projects Module
Project workspaces — the container Tasks, Sprints, TimeLogs and files will hang off. Full design in `PROJECT_MANAGEMENT_PLAN.md`; endpoint contract in `PROJECT_MANAGEMENT_API_SPEC.md`.

**One engine, two presets.** `Project.template` (`standard` | `it`) only SEEDS the board columns and feature toggles at creation. Afterwards `project.settings` and `project.taskStatuses` are the source of truth, so a Standard project can switch on a Gantt with one PATCH and no migration. Presets live in `src/config/projectTemplates.ts`.

- **Board columns are chosen at project creation**, in the setup popup: `POST /api/projects` accepts `taskStatuses[]`, and **order comes from the array position** — the popup's drag order IS the order, so two columns can't claim the same slot. `key` is derived from `label` when omitted, so the popup only asks for a name and a category. Omit the array entirely to seed the template's defaults. `normalizeTaskStatuses()` in `config/projectTemplates.ts` is shared by create and by `PUT /:id/statuses`, so a board can never be valid on one path and invalid on the other; creation validates columns BEFORE the quota check, so a malformed board never burns a project slot.
- **`taskStatuses[].category`** (`todo` | `in_progress` | `done`) is the stable machine-readable layer under the customer-renameable `label`. Every report, progress bar and "is it finished" check reads category, never label — same reasoning as Deal pipeline stages. A board must always keep at least one `todo` and one `done` column (422 otherwise), and at most 20 columns.
- **Visibility deliberately differs from Leads/Deals.** Those use the reporting-subtree filter (`getAssigneeAccessFilter`); Projects use `getProjectAccessFilter` in `src/utils/projectVisibility.ts` — owner and Admin-accessLevel members see everything, others see projects they belong to plus anything left at the default `visibility: 'workspace'`. Sales records are owned; project work is collaborative, so the reporting chain would make the module unusable. This is an intentional deviation, not an oversight.
- **Seeing a project ≠ writing to it.** `canWriteProject(req, project, 'member' | 'manage')` is a separate check. `manage` (settings, members, columns, archive) needs owner / Admin / project owner / projectRole `manager`; `member` also allows projectRole `member`; a `viewer` never writes.
- **`key` is immutable** after creation (422) — task keys `WEB-142` already reference it. `taskSeq` is the atomic counter behind those keys.
- **Optimistic locking**: `PUT /api/projects/:id` accepts `expectedUpdatedAt` (the value the client last read) and returns 409 `STALE_WRITE` if someone else saved first, instead of silently overwriting their edit.
- **Soft delete has a restore path.** `DELETE` moves the project and its milestones to trash; `POST /:id/restore` brings them back, and returns 409 if another project claimed the key meanwhile (the key index is partial on `isDeleted: false`). `GET /api/projects/trash` lists what is recoverable.
- **Archived projects still count toward the plan's project cap** — the archive response says so explicitly, because it surprises people.
- **Quotas** go through `src/utils/quotas.ts` — a deliberate stub over a hardcoded plan table (`assertProjectQuota` / `assertTaskQuota` / `assertStorageQuota`, throwing `QuotaExceededError` → 403 with a `code`). `getPlanForWorkspace()` currently resolves every workspace to the most permissive tier because no subscription code exists yet. When the real entitlement service lands, THAT FILE changes and no controller does.
- **`health`** (`on_track` | `at_risk` | `overdue`) and **`myRole`** are derived at read time, never stored. Because `health` is derived it filters the returned page rather than the total — the list response says so rather than hiding it.
- Three new `MODULE_SEEDS` keys: `projects`, `tasks`, `timesheets`. `Watch` and the notification module filter were extended with `project` + `task`.
- Milestones (`src/models/Milestone.ts`) are available on BOTH presets — they give non-IT teams a dated timeline without a Gantt.

**Not yet built, and deliberately honest about it:** `PUT /:id/statuses` validates `moveTasksTo` but migrates nothing, and `DELETE /:id/members/:memberId` accepts `reassignTo` without applying it — both return `tasksMigrated: 0` / `tasksReassigned: 0` plus a `note`. The contracts are fixed now so they do not change when the Tasks module arrives. `GET /:id/overview` is intentionally absent for the same reason: its numbers come from tasks.

| Method | Route | Auth | Description |
|--------|-------|------|-------------|
| POST | /api/projects | JWT + projects:write | Create (seeds columns/settings from template, runs project quota) |
| GET | /api/projects | JWT + projects:read | List — status, priority, template, clientId, ownerId/memberId (`me`), billable, archived, due/start ranges, health, tags, q, sort, paging |
| GET | /api/projects/trash | JWT (owner) | Soft-deleted projects |
| GET | /api/projects/:id | JWT + projects:read | Detail + members + columns + milestones + client |
| PUT | /api/projects/:id | JWT + projects:update | Update (key immutable; `expectedUpdatedAt` for optimistic locking) |
| DELETE | /api/projects/:id | JWT (owner) | Soft delete + cascade milestones |
| POST | /api/projects/:id/restore | JWT (owner) | Restore from trash |
| PATCH | /api/projects/:id/status | JWT + projects:update | Status change (stamps actualEndDate on completed) |
| PATCH | /api/projects/:id/settings | JWT + projects:update | Feature toggles (manage-level) |
| PUT | /api/projects/:id/board-config | JWT + projects:update | Swimlane, card fields, quick filters |
| PUT | /api/projects/:id/statuses | JWT + projects:update | Replace board columns (needs a todo and a done) |
| PATCH | /api/projects/:id/archive | JWT + projects:update | Archive / unarchive |
| POST | /api/projects/:id/members | JWT + projects:update | Add member(s), notifies each |
| PUT | /api/projects/:id/members/:memberId | JWT + projects:update | Change projectRole (owner must stay manager) |
| DELETE | /api/projects/:id/members/:memberId | JWT + projects:update | Remove (owner cannot be removed) |
| GET | /api/projects/:id/activity | JWT + projects:read | Timeline — type/from/to/actor filters, paginated |
| POST | /api/projects/:id/activity | JWT + projects:update | Manual note |
| GET | /api/projects/:id/milestones | JWT + projects:read | List |
| POST | /api/projects/:id/milestones | JWT + projects:write | Create |
| PUT | /api/projects/:id/milestones/:milestoneId | JWT + projects:update | Update (reached stamps reachedAt) |
| DELETE | /api/projects/:id/milestones/:milestoneId | JWT + projects:delete | Soft delete |

## Tasks Module
Tasks, subtasks and task links. Design in `PROJECT_MANAGEMENT_PLAN.md` §2.2, contract in `PROJECT_MANAGEMENT_API_SPEC.md` §3.

- **`projectId` is REQUIRED on `GET /api/tasks`.** Every Task index leads with `{ workspaceId, projectId, … }`, so no query can degrade into an unbounded collection scan. The two paths that legitimately cross projects are bounded by something else: `GET /api/tasks/my` (by assignee) and `GET /api/search?types=task` (by a required query string). Phase-6 portfolio reports must be a purpose-built aggregated endpoint, NOT a relaxation of this rule.
- **Hierarchy is three fixed levels enforced by `type`** — `epic > story/task/bug > subtask`, violations are 422. Subtasks inherit the parent's sprint and project, don't appear on the board by default, and their time rolls up. `PATCH /:id/parent` promotes/demotes without losing history.
- **`order` is ONE GLOBAL RANK PER PROJECT** (`src/utils/lexoRank.ts`), not a per-column position. A column is a *filter* over the globally-ranked list. Implementing it the other way is the more obvious-looking choice and it breaks the moment a card changes column. Board drags send the two NEIGHBOUR ids and the server computes the rank between them — a client-sent index is never trusted. Ranks for the END of the list (every new task) and the very TOP COUNT in base 36 at four digits ('n' → 'n001' → 'n002', top: 'mzzz' → 'mzzy') rather than halving a gap, so they stay four characters for ~600,000 appends; halving used to add a character per new task once the first digit reached 'z'. Only drops between two neighbours halve.
- **`TaskLink` replaced an embedded `dependencies[]` array.** One row per relationship, stored in ONE direction; the inverse label is rendered at read time (`blocks` ↔ `is blocked by`), so the two sides can't drift. Cycle detection runs on `blocks` only. Cross-project links are allowed; a link to a task the reader can't see returns `{ restricted: true }`, never a title.
- **`Task.relatedRecords[]`** links a task to a Lead/Deal/Client/SupportTicket — deliberately separate from TaskLink, because cycle detection and blocking semantics are meaningless for a Lead. This is what makes the module part of a CRM.
- **Moving a task between projects RE-KEYS it** and pushes the old key into `previousKeys[]`, which `resolveTaskRef` still resolves — so shared links, comment references and bookmarks never break.
- **Optimistic locking** on `PUT /api/tasks/:id` via `expectedUpdatedAt` → 409 `STALE_WRITE`.
- **Every `/api/tasks/:id` route also takes the task KEY** (`WEB-142`, current or retired) — the task's own page is `/dashboard/tasks/WEB-142`, Jira's `/browse` equivalent. `GET` also returns `parent` ({ key, title, type }) for the breadcrumb. A status change without neighbours (picked from a dropdown, not dragged) keeps the task's rank.
- **Quick-add parsing**: `"Fix login @ravi !high #bug tomorrow"` → assignee, priority, type, due date. Pure string parsing in `services/projectHelpers.ts`; unrecognised tokens stay in the title rather than being eaten.
- **`buildTaskFilter` (`src/services/taskFilters.ts`) is THE shared filter parser** — `GET /api/tasks` and `GET /api/tasks/export` both call it, so a CSV can never drift from what was on screen. `validateTaskFilterValues()` is a pure, DB-free pre-check so a typo'd enum is a 400 naming the key rather than a 500 from a downstream failure.

## Project Teams
A project can carry several **teams** (Tech, SEO, Marketing) — the `EmployeeTeam` groups from the Employee Directory. Each team gets its own task keys, sprints and assignee pool. A project with no teams behaves exactly as before.

- **`Project.teams[]`** = `{ teamId, key, taskSeq, addedAt }`. `key` is 2–6 chars (derived from the team name if omitted: Tech → TECH, Search Engine Optimisation → SEO) and is immutable once the team has tasks. Adding a team adds its members to the project.
- **Keys**: `allocateTaskKey(projectId, teamId?)` → `CWD-TECH-7` via an atomic `$inc` on `teams.$.taskSeq`. Each team counts from 1. No team → `CWD-7` as before.
- **`Task.teamId`**: required on top-level work when the project has more than one team (the only team is the default); subtasks inherit the parent's. Assignee must be a team member or the workspace owner (422 `ASSIGNEE_NOT_IN_TEAM`). A task and its parent must share a team.
- **`Sprint.teamId`**: sprints are per team. One ACTIVE sprint per project **per team** (unique index `{projectId, teamId, status}`; the legacy `{projectId, status}` index is dropped on boot by `dropLegacySprintIndex()`). Overlap is checked within a team only. `SprintScope` refuses a task from another team (`assertSameTeam`).
- **Filters**: `teamId` is a task filter key (`none` = team-less); `sprintId=active` is scoped by `teamId`; board `?type=scrum&teamId=`, sprint-planning, sprint list and velocity all take `teamId`.
- **Helpers**: `services/projectTeams.ts`.

| Method | Route | Auth | Description |
|---|---|---|---|
| POST | /api/projects/:id/teams | projects:update + manage | Add `teams: [{ teamId, key? }]`; members join the project |
| PUT | /api/projects/:id/teams/:teamId | same | Change key (422 `TEAM_KEY_LOCKED` once it has tasks) |
| DELETE | /api/projects/:id/teams/:teamId | same | Remove (409 `TEAM_HAS_WORK` while tasks/sprints exist) |
| PATCH | /api/tasks/:id/team | tasks:update | Move a task + subtasks to another team: re-keys, keeps old key in `previousKeys`, clears sprint, unassigns if not on new team |

`POST /api/projects` also accepts `teams`. Moving a task to another project takes `teamId` when the target has teams.

**Not covered yet:** team membership changes after a team is added do not sync into the project's member list; existing tasks created before teams were added keep team-less keys.

## Boards, Backlog & Sprints
- **A Scrum board is NOT a Kanban board with a filter.** One endpoint (`GET /api/projects/:id/board?type=`) serves both because they share columns and cards, but Scrum is sprint-scoped and carries a sprint header Kanban has no use for. `type=scrum` with no active sprint returns `{ needsSprint: true }` and an empty board, not a 404.
- **Boards and the backlog are VIEWS over `Task`** — there is no `Board` collection. A second home for column definitions is how a renamed column stops matching its cards. Presentation lives on the project: `taskStatuses[].wipLimit`, `boardConfig`, `settings.enforceWipLimit` (soft by default — a hard limit mostly teaches people to rename columns to escape it).
- **The board paginates PER COLUMN.** One page/limit across a whole board lets 200 cards in "Done" push "In Progress" off page one.
- **The backlog is CURSOR-paged**, not page-paged — a cursor survives someone else re-ranking mid-scroll, where offset pagination silently skips or repeats rows. It returns `totalPoints`/`totalEstimateHours` for the FILTERED SET, not just the page.
- **`Sprint.scopeChanges[]`** records every scope change after a sprint starts, so the burndown can draw a scope line. Without it a sprint that grew mid-flight renders as a team that missed its commitment.
- **Every way into or out of a sprint goes through `SprintScope`** (`src/services/sprintScope.ts`) — create, paste-a-list, bulk edit, clone, move-to-project and `PATCH /api/sprints/:id/scope`. It refuses a lone subtask and a task still in a COMPLETED sprint, moves everything under a task with it (stories AND their subtasks), and records the change on every ACTIVE sprint involved — the one left as well as the one joined. Refusals come back in the scope endpoint's `skipped[]` with a reason.
- **Sprint capacity is TYPED on the sprint** (`capacityPoints` / `capacityHours`), not derived. The planning screen compares it against what's actually committed — a sum over the sprint's own tasks with a per-assignee breakdown, so the screen stays one fast query with no leave/shift/attendance lookups. When no capacity has been set the comparison fields are `null` rather than a made-up number. (An earlier build computed capacity from approved leave and shift patterns; it was removed as unnecessary complexity. The one thing kept from it is a single lookup on `PATCH /api/tasks/:id/assign` that warns — never blocks — when a task's due date falls on the assignee's approved leave.)
- Completing a sprint REQUIRES `carryOver` (`backlog` | `next`) — incomplete work must go somewhere explicit.

## Time Tracking
Deliberately separate from Attendance: attendance answers "were you at work", this answers "what did you spend it on". They meet only in `GET /api/time-logs/reports/utilisation`.

- **One running timer per person, enforced by a partial unique index** on `{ memberId, endedAt: null }` — two tabs and two clicks can't race past an app-level check.
- **`dateKey` ('YYYY-MM-DD') is stored, computed once at write time**, so the timesheet is a simple group-by, backdated entries land in the right week, and the per-workspace timezone migration stays additive.
- **You can only log time against a project you're a MEMBER of** — seeing a workspace-visible project is not permission to bill against it (403 `NOT_A_PROJECT_MEMBER`).
- **Approval follows the REPORTING LINE, not the project** — `reportingManager` falling back to the workspace owner, same as Leave/WFH. One approver per person, one weekly submission however many projects they touch. Stamped at SUBMIT time so a four-day-old draft never carries a stale approver. Self-approval is rejected at the API layer too. **Reading** other people's time (`timeLogReadScope`): the workspace owner and Admins read everyone's — and with no `memberId` they GET everyone's in the list and the export; everyone else reads their own plus entries submitted to them for approval. Project managers have no extra read access to project time (it exposed one employee's entries to any other).
- Submitted/approved entries are locked from editing (422 `TIMELOG_LOCKED`) — approved time is a financial record.

### Clock rules
- A clock only starts for someone who is available (`services/availability.ts`): checked in if they use attendance, not on full-day leave, otherwise not on a holiday or configured weekly off.
- It stops at check-out, auto check-out, leave approval and after 12 hours (`MAX_AUTO_TIMER_HOURS`), and is split at IST midnight. Check-in restarts it for tasks still In Progress (`jobs/projectJobs.ts › startAutoTimerJobs`).

## Utility Module (To-Do, My Notes, Timesheet)
- `/api/todos` and `/api/notes` are private per user: every query filters `workspaceId` AND `ownerId` from the token. The owner and Admins cannot read a member's items. No role permission, not a billing module.
- Global switch `utility` (`config/globalModules.ts`) closes `/api/todos`, `/api/notes` and `/api/timesheet` when plan limits are enforced.
- Note HTML is sanitised server side (`controllers/notes.ts › cleanNoteHtml`); 200 KB limit; `expectedUpdatedAt` gives `409 STALE_WRITE`. Pin, colour and archive do not move `updatedAt`.
- `jobs/utilityJobs.ts`: to-do reminders every 5 minutes (the email never includes the to-do text); daily purge of 30-day-old trash and of members removed 90+ days ago. Removed members' timesheets are kept, as work records.
- Timesheet (`/api/timesheet`, `models/TimesheetEntry.ts`) is filled by hand and is independent of Projects and `TimeLog`. Drafts are private. Submitting sends them to a reviewer the person picks: a member chooses their reporting manager (default), the owner or an Admin; the owner chooses any active team member. Nothing approves itself and nobody decides their own.

## Comments & Attachments
- **One polymorphic `Comment` model** keyed by `(module, entityId)`, with `projectId` denormalised. Replaces what would have been a fourth one-off implementation; the existing three (SupportTicketComment, Client.comments[], HireServiceComment) get retro-fitted later.
- **Mentions are re-parsed and re-validated SERVER-SIDE** from the body on every write (`@[Name](TeamMember:66f…)`). The client's array is ignored entirely — trusting it would let a crafted request notify anyone in any workspace. @mentions are always notified, watch or not.
- **Attachments reuse the existing S3 service** — three new keys in `config/fileUploads.ts` and `FileAsset` gains `projectId` (denormalised, so the project Files tab is ONE indexed query), `description`, `label`, `scanStatus` (reserved; virus scanning is not built).
- **Storage quota is checked at UPLOAD-URL time**, not at confirm — telling someone they're out of space after a 40MB upload is a bad way to deliver it.
- **File types are a broad allow-list, not "anything".** `.svg`, `.html`, `.js` and executables are deliberately excluded: the bucket serves files back into customers' browsers, and an SVG is an image by every UI convention that can carry `<script>`. Every presigned GET except images and PDFs also forces `Content-Disposition: attachment`.
- **Comment attachments use upload-then-claim** (the file exists before the comment does), which creates orphans — hence the `fileCleanup` cron.

## Exports
`src/controllers/exports.ts` + `src/utils/csv.ts`. Six CSV exports: tasks, projects, time logs, timesheet (matrix shape), gantt, files.

- **Export and list share ONE filter parser.** A second implementation drifts within a month and produces a CSV that doesn't match what was on screen — the most common complaint about export features anywhere. Exports also run through the same `getProjectAccessFilter`, so they can never reveal a row the list would hide.
- **CSV details that decide whether the file opens correctly**: UTF-8 **with BOM** (without it Excel on Windows mangles ₹ and Devanagari), RFC 4180 quoting, `\r\n` line endings, streamed from a cursor, and a **formula-injection guard** — any cell starting `=` `+` `-` `@` gets a `'` prefix so a task titled `=cmd|'/c calc'!A1` can't execute when a colleague opens it.
- Bounded by construction: task export requires `projectId`, time-log export requires `from`/`to` (max 12 months). 50,000-row cap → 413. Every export is audit-logged with its filters and row count.

## Saved Views
`src/models/SavedView.ts`, `src/services/savedViews.ts` (pure validation — no DB), `src/controllers/views.ts`, `src/routes/views.ts`. Handover §9: the substitute for Jira's JQL — one "Save view" button on each filter bar and one dropdown.

- **A screen is `(scope, projectId)`** — `board` | `backlog` | `list` | `gantt` need a projectId; `my_tasks` must omit it (cross-project by design, and never shared). Names are unique per person per screen (case- and space-insensitive, via `nameKey`); 50 views per person per screen (422 `VIEW_LIMIT_REACHED`).
- **Filters are stored as the QUERY GRAMMAR, never resolved.** `assigneeId: "me"` follows whoever opens the view and `sprintId: "active"` follows the sprint — that is what makes a shared "current sprint QA queue" worth sharing. Known keys are `TASK_FILTER_KEYS` in `services/taskFilters.ts` (plus `includeCompleted` on gantt, `includeArchivedProjects` on My Tasks); a test fails if the parser reads a key that list doesn't have. Unknown keys are dropped and echoed as `ignoredFilters`; an invalid value for a known key is a 400 naming it — the same checks GET /api/tasks runs, plus ids, dates and booleans, because a saved view is opened again weeks later. `projectId`, `page`, `limit`, `cursor`, `sort`, `groupBy`, `limitPerGroup` are stripped.
- **`groupBy` means what the screen groups by**: list = status/assignee/priority/type/sprint, board = its swimlanes (assignee/priority/epic/story), backlog = epic; gantt and My Tasks take none. `sort` is up to 3 `TASK_SORTABLE` fields; an unknown one is a 400.
- **Visibility**: your own views plus the shared views of projects you can see. Another person's personal view is a 404, not a 403. **Edits**: personal views are owner-only; a shared view can also be changed by whoever manages the project (`canWriteProject(..., 'manage')`). Sharing needs project write access (`'member'`). `scope` and `projectId` never change (422).
- **Defaults are per person**, in `SavedViewDefault` (unique per person per screen, so setting one replaces the last atomically). Un-sharing a view removes it from everyone else's defaults; deleting removes it from all. Soft delete; the name index is partial on `isDeleted: false`, so the name is free again immediately.

| Method | Route | Auth | Description |
|--------|-------|------|-------------|
| GET | /api/views | JWT + tasks:read | Views for a screen (`scope`, `projectId`), own + shared, sorted by `order`, `isOwn`/`isDefault`/`canEdit` resolved |
| POST | /api/views | JWT + tasks:write | Save (409 `VIEW_NAME_TAKEN` carries the clashing `viewId` for "Overwrite it?") |
| PUT | /api/views/:viewId | JWT + tasks:update | Update name, filters, sort, groupBy, columns, isShared, isDefault, order |
| DELETE | /api/views/:viewId | JWT + tasks:delete | Soft delete |
| PATCH | /api/views/:viewId/default | JWT + tasks:update | Pin (or `isDefault: false` to clear) the caller's default for that screen |

## Project Management Cron Jobs
`src/jobs/projectJobs.ts`, started from `index.ts` via `startProjectManagementJobs()`.

| Job | Schedule | What it does |
|---|---|---|
| `taskDueReminder` | 08:00 IST | Due-tomorrow pings, plus ONE overdue digest per person (not one per task — the fastest way to get a tool muted) |
| `idleTimerGuard` | hourly | Auto-stops timers running over 12h, capped at the limit rather than inventing the hours. Prevents the Friday-timer-into-Monday 68-hour day |
| `sprintEndReminder` | 08:30 IST | Tells the team a sprint ends today, with the open count |
| `projectProgressRecalc` | 00:30 IST | Reconciles cached progress/subtask counters, marks passed milestones `missed` |
| `fileCleanup` | 01:30 IST | Reaps pending uploads >24h and unclaimed comment attachments >7d — deleting the S3 OBJECT too, or you keep paying for bytes nobody can see |

## Popup Forms
Website popups — a separate module from Website Forms. Full design, API table, security and deviations from the handover: `Documents/POPUP_FORMS_MODULE.md`.

- **Rules are pure** in `src/config/popupForms.ts` (normalisers, publish validation, targeting, submission validation) — controllers, public endpoints and `tests/popupForms.test.ts` share them. The runtime (`src/assets/popup/popup.js`) mirrors the targeting/frequency half; keep them in sync.
- **Draft vs live**: edits change the draft only; `POST /:id/publish` validates, snapshots to `publishedConfig` + `PopupPublishment`, bumps `version`. The public API serves only `publishedConfig`.
- **Public API** (`/api/public/popup-forms`) is mounted before helmet with open CORS; scoped by the workspace's public key (`PopupSettings.publicKey`, rotatable), origin-checked against allowed domains. `submitted` events are written only by the submit endpoint.
- **CRM**: matches existing Leads by email/phone (no Contacts module yet); can also create a Deal. Notifications use module `popupForm`; email categories `popupForms` / `popupFormsSubmitter`.
- **Permissions**: module `popupForms` (read/write/update/delete); sensitive settings + key rotation need owner/Admin.
- Mounted at `/api/popup-forms` with an `/api/v1/popup-forms` alias (the handover's paths).

## Conventions
- All routes mounted under `/api/<module>`
- New modules: `app.use('/api/<module>', <module>Routes)` in index.ts
- Every route file must include `@swagger` JSDoc for each endpoint
- Keep `.env` out of git — use `.env.example` as the template

## CRM Automation & Engagement (`/api/crm-automation`)

Workflows, email + WhatsApp campaigns, templates, history, analytics, channel status.

- Code: `src/services/automation/*` (pure rules in `rules.ts`; engine, events, scanner, delivery, inbound, reports), `src/models/Automation*.ts`, `src/controllers/crmAutomation.ts`, `src/routes/crmAutomation.ts`, public unsubscribe `src/routes/publicAutomation.ts`, worker `src/jobs/automationWorker.ts`.
- No Redis/BullMQ: durable delays and campaign batches use Mongo atomic leases (`nextRunAt`, `leaseUntil`) like the other workers. A paused/crashed process resumes from the database.
- A workflow is edited as a draft; **activation freezes an immutable `AutomationWorkflowVersion`**. Running executions keep the version they started on.
- Event hooks: controllers call `emitCrmEvent(...)` AFTER the CRM save (leads, deals, forms, appointment forms, popup forms). It never throws into the caller. Bulk import does not fire `lead_created`. Changes made by automation do not emit events (no loops).
- WhatsApp reuses Marketing: `MarketingConnection`, approved `MarketingWhatsAppTemplate`, `MarketingConsent` (a phone number is never consent), credits. The log row is written `sending` BEFORE the provider call; a crash makes it `uncertain` and it is never auto-resent.
- Email reuses the `EmailOutbox` (category `crmAutomation`, type `automation.message`, one credit each, dedupeKey). The Brevo SMTP provider gives no delivery/open/click callbacks, so email shows queued/sent only — never invent those numbers.
- Permissions: `crmAutomation`, `crmAutomationActivate`, `crmAutomationCampaigns`, `crmAutomationTemplates`, `crmAutomationIntegrations`, `crmAutomationLogs`.
- Env: `API_BASE_URL` (absolute base for unsubscribe links), `AUTOMATION_MAX_PER_LEAD_PER_DAY` (default 5), `AUTOMATION_TICK_SECONDS` (default 15), `AUTOMATION_WORKER_DISABLED`, `AUTOMATION_KICK=false` (turn off the instant first run). Worker only starts when `RUN_JOBS` is on.
- Tests: `tests/automationRules.test.ts` (node:test, no DB), `tests/integration/crmAutomation.test.ts` (jest + Mongo).
