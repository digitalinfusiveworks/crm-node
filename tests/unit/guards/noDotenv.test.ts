/** Guard: a developer's .env must never reach the tests, or they pass on a laptop and fail on CI. */
import dotenv from 'dotenv';

describe('guard — .env isolation', () => {
  it('TC-GUARD-011 @smoke dotenv.config() loads nothing while Jest runs', () => {
    const before = { ...process.env };
    expect(dotenv.config()).toEqual({ parsed: {} });
    expect(process.env).toEqual(before);
    expect(process.env.BILLING_TRIAL_MINUTES).toBeUndefined();
  });
});
