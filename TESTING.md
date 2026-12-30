# Testing — KeywordsFly CRM backend

Three test runners live side by side:

| Runner | Location | What it covers | Command |
|---|---|---|---|
| **node:test** (original) | `tests/*.test.ts` | Module-level suites written with the code (billing v2, pricing v3, performance, recruitment, PM …) | `npm run test:node` |
| **Jest — unit** | `tests/unit/**` | Pure functions, services and middleware with mocks — no DB, no network | `npm run test:unit` |
| **Jest — integration** | `tests/integration/**` | The real Express app via Supertest against an in-memory MongoDB | `npm run test:integration` |
| **Playwright — API e2e** | `e2e/api/**` | Multi-step user journeys over real HTTP against a booted server | `npm run test:e2e` |

`npm test` runs node:test then Jest. `npm run test:ci` runs node:test and Jest (without coverage; use `npm run test:coverage` for the coverage gate) — both always run, and it fails if either fails — and is what CI runs (`.github/workflows/tests.yml`), followed by `npm run test:e2e`.

Every Jest and Playwright test title starts with a stable ID (`TC-<MODULE>-<NNN>`) and carries `@smoke` (critical path) or `@regression`. `npm run test:catalog` regenerates **`tests/TEST_CASES.md`**, the catalogue of every case, grouped by module, with the known defects listed at the top. The IDs are meant to be reused by QA / Playwright automation and in bug reports.

## Commands

```bash
npm run test:pr           # RUN BEFORE EVERY PUSH: everything CI runs (type check, node:test, Jest, Playwright); results are saved in test-logs/ (local only, git-ignored)
npm run test:pr -- jest   # only some of its steps: typecheck, node, jest, e2e
npm test                  # node:test + all Jest suites
npm run test:node         # original node:test suites only
npm run test:unit         # Jest unit project
npm run test:integration  # Jest integration project
npm run test:coverage     # Jest with coverage (coverage/ — html + lcov); fails under the 90% gate
npm run test:coverage:all # Jest + node:test coverage, then the combined line % (scripts/coverage-report.js)
npm run test:ci           # node:test + Jest --ci on half the CPU cores (no coverage: collecting it crashes Node on CI)
npm run test:e2e          # Playwright API suite (boots e2e/server.ts automatically)
npm run test:e2e:smoke    # only @smoke journeys
npm run e2e:server        # boot the e2e server by hand (http://127.0.0.1:8100)
npm run test:catalog      # regenerate tests/TEST_CASES.md
npm run typecheck:tests   # tsc over the Jest + Playwright code (Jest itself does not type-check)

npx jest tests/integration/leads.test.ts      # one file
npx jest -t "TC-LEAD-001"                     # one case by ID
npx playwright test --grep "TC-SALES-E2E"     # Playwright by ID
TEST_LOGS=1 npx jest …                        # show app console output (silenced by default)
```

Tests ignore your `.env` (CI has none), so a setting there can't make a test pass on your machine and fail on CI. To run with a setting, pass it in the shell: `BILLING_TRIAL_MINUTES=5 npx jest …`.

No local MongoDB is needed: `mongodb-memory-server` downloads a `mongod` binary on first run (cached in `~/.cache/mongodb-binaries`). Behind a proxy, or with a system `mongod`, set `MONGOMS_SYSTEM_BINARY=/path/to/mongod`. To run against an existing server, set `TEST_MONGO_URI`. Each Jest worker gets one throwaway database per run.

## How the Jest suites are wired

- **Transpiler:** `@swc/jest` (fast, no type-checking — run `npm run typecheck:tests`). `transformIgnorePatterns` lets the ESM-only dependencies of `sanitize-html` (htmlparser2, domhandler, domutils, dom-serializer, domelementtype, entities) through.
- **`src/app.ts`** builds and exports the Express app (plus `configuredOrigins`). `src/index.ts` only connects to Mongo, seeds, starts cron jobs and listens. Tests import `app` without opening a port.
- **`tests/setup/env.ts`** pins a deterministic environment: `NODE_ENV=test`, `TZ=UTC`, a fixed `JWT_SECRET`, `EMAIL_DELIVERY_MODE=log`, plan limits and billing jobs off, a test `DOCUMENT_ENCRYPTION_KEY`, and no superadmin, OTP-pepper or affiliate env.
- **`tests/setup/globalSetup.ts`** starts one MongoMemoryServer for the whole run. **`tests/setup/integration.ts`**:
  - connects to **one database per worker per run** (files on a worker run one after another, so they share it), passing `runtimeAdapters: { os }`, because mongodb driver 7.x loads `os` with a dynamic `import()` that fails inside Jest's VM;
  - builds indexes with `syncIndexes()` only for models that worker hasn't indexed yet (tracked in a `__test_indexed` collection) and with Mongoose `autoIndex` off. Building ~160 models' indexes takes 10–60 s on macOS with a replica set; doing it for every file made setup exceed the hook timeout ("Exceeded timeout of 60000 ms for a hook"). The setup hook has its own 5-minute limit for the first file;
  - syncs indexes;
  - before every test, wipes all collections, re-seeds the module catalogue and resets the mocks.
- **Mocks** (`tests/mocks/`) are in-memory fakes for `emailService` (outbox + `lastOtpFor()`), `emailProvider` (`sentMail`), `s3Service` (fake bucket + `putFakeObject()`) and `realtime/socket`. Nothing leaves the machine.
- **Factories** (`tests/helpers/factories.ts`) provide `createOwner`, `createMember(owner, { accessLevel, permissions })`, `createRole`, `createSuperAdmin` and `missingId`. Passwords are pre-hashed and tokens come from the app's own `signToken`, so tests skip the OTP flow. Pure payload builders live in `tests/helpers/data.ts` and are shared with Playwright.
- **`expectStatus(res, 201)`** (`tests/helpers/api.ts`) fails with the response body in the message, which is much faster to debug than a bare status mismatch.
- **Route inventory** (`tests/integration/routeInventory.test.ts`) parses `app.ts` and `routes/*.ts`, then sends an anonymous request to every endpoint (~920). Any endpoint that isn't on the explicit public allow-list must return 401. A new route that forgets its auth middleware fails CI. When you add a deliberately public route, add it to `PUBLIC` in that file.
- **Coverage** uses the V8 provider. The repo-wide `"minimatch": "^11"` override breaks Istanbul's `babel-plugin-istanbul` ("minimatch is not a function"). Thresholds in `jest.config.js` are a ratchet set just under the measured figures; raise them as coverage grows.
- **Coverage target: 90% of lines.** Measured 12 Nov 2026 (Jest alone): lines/statements **90.1%**, functions 89.8%, branches 64.6%; Jest + node:test combined: **91.1%** of lines. The gate in `jest.config.js` is lines/statements 90, functions 89, branches 64 — CI fails if a change drops below it, so new code needs tests. `npm run test:coverage:all` prints the combined figure, a per-folder table and the largest gaps.
- **Not worth testing — delete instead:** `createTimeLog`, `startTimer` and `submitTimesheet` in `src/controllers/timeLogs.ts` (no route uses them; ~180 lines) and `src/utils/slug.ts` (nothing imports it). Removing them raises coverage with no new tests.

## Playwright (API e2e)

`playwright.config.ts` starts `e2e/server.ts`, which boots the real app (all seeds) against an in-memory MongoDB on `127.0.0.1:8100`. The server sets `ALLOW_DEV_OTP=true`, so every OTP is `123456` (`E2E_OTP`). Specs drive real signup → OTP → company → business flows through `e2e/support/api-client.ts` and fixtures in `e2e/support/fixtures.ts`. Point `E2E_BASE_URL` at a deployed staging API to run the same journeys there; never point it at production.

Reports: `playwright-report/` (HTML) and `test-results/` (traces on failure) — both git-ignored.

## Known defects (`it.failing`)

Confirmed bugs are written as `it.failing` tests. They pass while the bug exists and turn **red once it is fixed**; then delete `.failing`. The live list is at the top of `tests/TEST_CASES.md`. At the time of writing:

| ID | Defect |
|---|---|
| TC-PAY-023 | `GET /api/employees/:id/salary` returns a colleague's salary to any member. |
| TC-ONB-005b | Identity-document scans can still be *listed* by any colleague via `/api/files` (downloading them was fixed in #94 — TC-ONB-005). |
| TC-EXPC-002 | An expense category can be moved under its own subcategory (creates a cycle). |
| TC-EXPL-005 | A malformed GSTIN on an expense is accepted. |
| TC-TFLT-006 | An invalid `dueFrom` date on the task list returns 500 instead of 400. |
| TC-PAY-003 | `PayrollConfiguration.isComplete` is only computed in `pre('save')`, but the PUT uses `findOneAndUpdate`, so it never becomes complete and regular payroll runs are blocked. |
| TC-PAY-032 | Payroll runs include every active CRM login, ignoring `isEmployee`. |
| TC-SRCH-005 | Global search returns client records to members without `clients:read`. |
| TC-SRCH-006 | Search rejects `types=appointmentForm` (casing mismatch). |
| TC-LEAD-007 | A lead's owner can be set to another workspace's owner. |
| TC-LEAD-030b | Leads list `counts` per status are always 0. |
| TC-LEAD-045 | A soft-deleted lead can still be edited. |
| TC-LEAVE-031 | Leave overview never shows anyone on leave (populate bug). |
| TC-ATTCOR-002 | Approving an attendance correction doesn't recompute the day's status. |
| TC-WFH-003b | A WFH request with an invalid date returns 500 instead of 400. |
| TC-FILE-002b | A non-ObjectId `entityId` returns 500 instead of 400. |
| TC-UNIT-ILINK-008 | A protocol-relative URL (`//other-host/x`) is treated as internal. |
| (no test) | `verifyCaptcha` in `src/services/popupFormService.ts` never clears its 5 s abort timer when `fetch` throws — wrap the call in `try … finally { clearTimeout(timer) }`. |


## Conventions for new tests

1. Pick the module prefix (see `MODULE_NAMES` in `scripts/generate-test-catalog.js`, and add yours there) and the next free number.
2. Title: `TC-XXX-NNN @smoke|@regression <behaviour in plain words>`.
3. Integration tests should build their own data with the factories. Never rely on another test's data; the DB is wiped before each test.
4. Assert the contract (status, shape, side effects in the DB), not incidental details.
5. Found a bug? Write the test for the **correct** behaviour as `it.failing('TC-… [BUG] …')`, and add it to the table above.
6. Run `npm run test:catalog` and commit `tests/TEST_CASES.md`.
