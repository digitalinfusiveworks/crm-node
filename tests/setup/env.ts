/**
 * Runs before every test file (unit + integration). Pins every environment
 * variable the app reads so tests never depend on — or leak into — a
 * developer's real `.env` (dotenv never overrides a variable already set).
 */
process.env.NODE_ENV = 'test';
process.env.DOTENV_CONFIG_QUIET = 'true';
process.env.TZ = 'UTC'; // IST helpers must not depend on the host timezone

process.env.JWT_SECRET = 'test-jwt-secret-do-not-use-in-prod-0123456789abcdef';
process.env.JWT_EXPIRES_IN = '30d'; // long: tests freeze and move the clock by hours or days after logging in
process.env.CLIENT_URL = 'http://localhost:3000';
process.env.SITE_URL = 'https://cubigent.com';

// Real values must never be used from tests: email + S3 are mocked, but pin
// harmless placeholders in case any code path reads them directly.
process.env.BREVO_SMTP_LOGIN = 'test-login';
process.env.BREVO_SMTP_KEY = 'test-key';
process.env.EMAIL_FROM_ADDRESS = 'noreply@test.local';
process.env.AWS_REGION = 'us-east-1';
process.env.AWS_S3_BUCKET = 'test-bucket';
process.env.AWS_ACCESS_KEY_ID = 'test';
process.env.AWS_SECRET_ACCESS_KEY = 'test';

delete process.env.SUPERADMIN_EMAIL;
delete process.env.SUPERADMIN_PASSWORD;

// Mongoose 9 warns once per call site about the deprecated `{ new: true }`
// option used across controllers. That's a codebase-wide cleanup item, not a
// test failure — keep it out of test output.
const emitWarning = process.emitWarning.bind(process);
(process as any).emitWarning = (warning: any, ...rest: any[]) => {
  const text = typeof warning === 'string' ? warning : warning?.message;
  if (typeof text === 'string' && text.startsWith('mongoose: the `new` option')) return;
  return (emitWarning as any)(warning, ...rest);
};

// Main-branch additions: never send real email, never enable dev OTP implicitly,
// keep billing / plan-gating jobs inert unless a test opts in.
process.env.EMAIL_DELIVERY_MODE = 'log';
delete process.env.ALLOW_DEV_OTP;
delete process.env.OTP_PEPPER;
process.env.ENFORCE_PLAN_LIMITS = 'false';
process.env.BILLING_JOBS_DISABLED = 'true';
process.env.PAYMENTS_MODE = 'test';
delete process.env.BILLING_TRIAL_MINUTES;
// Payment gateways: fixed fake credentials so tests never depend on a
// developer's .env (src/app.ts calls dotenv.config(), which only fills vars
// that are not already set). Network calls are stubbed by tests/helpers/fakeGateways.ts.
for (const k of Object.keys(process.env)) if (/^(RAZORPAY|CASHFREE|PAYPAL)_/.test(k)) delete process.env[k];
Object.assign(process.env, {
  RAZORPAY_KEY_ID: 'rzp_test_fake', RAZORPAY_KEY_SECRET: 'rzp_test_secret', RAZORPAY_WEBHOOK_SECRET: 'rzp_webhook_secret',
  CASHFREE_APP_ID: 'cf_test_app', CASHFREE_SECRET_KEY: 'cf_test_secret',
  PAYPAL_CLIENT_ID: 'pp_test_client', PAYPAL_CLIENT_SECRET: 'pp_test_secret', PAYPAL_WEBHOOK_ID: 'pp_webhook',
  RAZORPAY_API_BASE: 'https://api.razorpay.com/v1', CASHFREE_API_BASE: 'https://cashfree.fake/pg', PAYPAL_API_BASE: 'https://paypal.fake',
});
process.env.DOCUMENT_ENCRYPTION_KEY = '3f9c1e7a5b2d4f6081a3c5e7f9b1d3e5a7c9e1f3b5d7f9a1c3e5b7d9f1a3c5e7';
process.env.APP_URL = 'http://localhost:3000';
process.env.PUBLIC_APP_URL = 'http://localhost:3000';
delete process.env.AFFILIATE_API_URL;
