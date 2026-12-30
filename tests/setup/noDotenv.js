/**
 * Tests must not read the developer's own .env: CI has none, so any setting in it (BILLING_TRIAL_MINUTES, real
 * gateway or AWS keys …) makes a test behave differently on a laptop than on CI. src/app.ts calls dotenv.config();
 * this turns that call into a no-op for the node:test suites (npm run test:node) and the Playwright server.
 * Jest does the same through tests/mocks/dotenv.js.
 */
require('dotenv').config = () => ({ parsed: {} });
