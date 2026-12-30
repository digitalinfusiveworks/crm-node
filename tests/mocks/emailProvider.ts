/**
 * In-memory stand-in for src/services/emailProvider.ts. Both provider getters
 * return the same fake, so nothing can reach Brevo from a test. Sent mail is
 * recorded in `sentMail` for assertions (client documents, recruitment,
 * performance and billing emails all go through here).
 */
const actual = jest.requireActual('../../src/services/emailProvider');

export const sentMail: Array<{ to: string; subject: string; html: string; attachments?: any[] }> = [];

const fakeProvider = {
  name: 'test',
  send: jest.fn(async (email: any) => {
    sentMail.push({ to: email.to, subject: email.subject, html: email.html, attachments: email.attachments });
    return { messageId: `test-${sentMail.length}` };
  }),
};

export const PermanentEmailError = actual.PermanentEmailError;
export const BlockedContentError = actual.BlockedContentError;
export const SuppressedRecipientError = actual.SuppressedRecipientError;
export const SendingPausedError = actual.SendingPausedError;
export const UncertainEmailError = actual.UncertainEmailError;
export const ProviderUnavailableError = actual.ProviderUnavailableError;
export const getEmailProvider = jest.fn(() => fakeProvider);
export const getBrevoEmailProvider = jest.fn(() => fakeProvider);

export function resetSentMail(): void {
  sentMail.length = 0;
}
