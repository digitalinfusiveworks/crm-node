/**
 * Jest configuration — two projects so the fast, dependency-free unit suite can
 * run on its own (`npm run test:unit`) while the API integration suite boots a
 * throwaway in-memory MongoDB (`npm run test:integration`).
 *
 * @type {import('jest').Config}
 */
// @swc/jest: transpile-only and ~20x faster than ts-jest on this codebase.
// Type-checking of tests is a separate step: `npm run typecheck:tests`.
const swc = ['@swc/jest', { swcrc: false, jsc: { parser: { syntax: 'typescript' }, target: 'es2020', keepClassNames: true }, module: { type: 'commonjs' } }];

// ESM-only packages (pulled in by sanitize-html) must be transpiled to CJS for
// Jest; everything else in node_modules is left alone.
const ESM_DEPS = 'htmlparser2|domhandler|domutils|dom-serializer|domelementtype|entities|css-select|css-what|parse5|parse5-htmlparser2-tree-adapter|parse5-parser-stream';

const shared = {
  testEnvironment: 'node',
  transform: { '^.+\\.[tj]s$': swc },
  transformIgnorePatterns: [`/node_modules/(?!(${ESM_DEPS})/)(?!.*/node_modules/(${ESM_DEPS})/)`],
  moduleFileExtensions: ['ts', 'js', 'json'],
  setupFiles: ['<rootDir>/tests/setup/env.ts'],
  moduleNameMapper: { '^dotenv$': '<rootDir>/tests/mocks/dotenv.js' }, // never read a developer's .env
  clearMocks: true,
  restoreMocks: false,
};

module.exports = {
  // Global coverage settings (projects inherit these).
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/index.ts', // process bootstrap only (listen / cron / DB connect)
    '!src/config/swagger.ts',
    '!src/jobs/**', // cron schedulers — business logic they call is tested directly
    '!src/assets/**',
  ],
  // V8 coverage: works with @swc/jest and avoids babel-plugin-istanbul, which
  // breaks under the repo-wide "minimatch": "^11" override (minimatch is not a function).
  coverageProvider: 'v8',
  coverageDirectory: '<rootDir>/coverage',
  coverageReporters: ['text-summary', 'lcov', 'html', 'json-summary', 'json'],
  // Coverage gate (V8). Target: 90% of lines/statements. Measured on Main,
  // 12 Nov 2026: lines/statements 90.1%, functions 89.8%, branches 64.6%.
  // CI fails if coverage drops below these, so new code needs tests. The
  // node:test suites (npm run test:node) also exercise src/ but are not
  // counted here — `npm run test:coverage:all` reports the combined figure.
  coverageThreshold: {
    global: { statements: 90, branches: 64, functions: 89, lines: 90 },
  },
  projects: [
    {
      ...shared,
      displayName: 'unit',
      testMatch: ['<rootDir>/tests/unit/**/*.test.ts'],
    },
    {
      ...shared,
      displayName: 'integration',
      testMatch: ['<rootDir>/tests/integration/**/*.test.ts'],
      globalSetup: '<rootDir>/tests/setup/globalSetup.ts',
      globalTeardown: '<rootDir>/tests/setup/globalTeardown.ts',
      setupFilesAfterEnv: ['<rootDir>/tests/setup/integration.ts'],
    },
  ],
};