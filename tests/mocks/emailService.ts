/**
 * In-memory stand-in for src/services/emailService.ts. Every "sent" email is
 * pushed to `outbox` so tests can assert on it (e.g. read the OTP a user was
 * emailed) without touching Brevo.
 */
export interface SentEmail {
  kind: 'otp' | 'welcome';
  to: string;
  otp?: string;
  purpose?: string;
  name?: string;
}

export const outbox: SentEmail[] = [];

export const sendOtpEmail = jest.fn(async (to: string, otp: string, purpose: string) => {
  outbox.push({ kind: 'otp', to, otp, purpose });
});

export const sendWelcomeEmail = jest.fn(async (to: string, name: string) => {
  outbox.push({ kind: 'welcome', to, name });
  return true;
});

/** Most recent OTP emailed to `to` (optionally for a given purpose). */
export function lastOtpFor(to: string, purpose?: string): string | undefined {
  const match = [...outbox]
    .reverse()
    .find((m) => m.kind === 'otp' && m.to.toLowerCase() === to.toLowerCase() && (!purpose || m.purpose === purpose));
  return match?.otp;
}

export function resetOutbox(): void {
  outbox.length = 0;
}
