import { defineConfig } from '@playwright/test';
import { BASE_URL, E2E_PORT } from './e2e/support/env';

/**
 * Playwright — API-level end-to-end specs (e2e/api) against the real server.
 *
 *   npm run test:e2e                 # boots e2e/server.ts automatically
 *   npm run test:e2e -- --grep @smoke
 *   E2E_BASE_URL=https://staging-api… npm run test:e2e   # run against a deployed env
 *
 * Test titles carry the same TC-* ids as the Jest suites and tests/TEST_CASES.md,
 * so a failing id maps 1:1 to the documented case (and to frontend UI specs that
 * reuse e2e/support/*).
 */
const external = !!process.env.E2E_BASE_URL;

export default defineConfig({
  testDir: './e2e',
  testMatch: /.*\.spec\.ts$/,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: 30_000,
  reporter: process.env.CI
    ? [['list'], ['junit', { outputFile: 'test-results/e2e-junit.xml' }], ['html', { open: 'never' }]]
    : [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: BASE_URL,
    extraHTTPHeaders: { Accept: 'application/json' },
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'api', testDir: './e2e/api' }],
  webServer: external
    ? undefined
    : {
        command: 'npx ts-node --transpile-only e2e/server.ts',
        url: `http://127.0.0.1:${E2E_PORT}/health`,
        reuseExistingServer: !process.env.CI,
        timeout: 300_000, // the server builds every index before it listens: over 2 minutes on a busy laptop
        // Server logs are noisy (expected email-send failures etc.) — set E2E_DEBUG=1 to see them.
        stdout: process.env.E2E_DEBUG ? 'pipe' : 'ignore',
        stderr: process.env.E2E_DEBUG ? 'pipe' : 'ignore',
      },
});
