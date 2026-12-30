/** services/emailContentFilter — which emails the blocked-word list stops, and that no provider can be reached around it. */
const sendMail = jest.fn();
jest.mock('nodemailer', () => ({ __esModule: true, default: { createTransport: () => ({ sendMail: (...a: any[]) => sendMail(...a) }) } }));

import { applyContentFilter, cleanWords, findBlockedWord, findBlockedWordInEmail, DEFAULT_BLOCKED_WORDS } from '../../../src/services/emailContentFilter';
import { BlockedContentError, getBrevoEmailProvider, PermanentEmailError } from '../../../src/services/emailProvider';

const use = (...words: string[]) => applyContentFilter({ enabled: true, words });

describe('services/emailContentFilter', () => {
  beforeEach(() => {
    use('ass', 'scam*', 'send your password', 'गाली');
    sendMail.mockReset().mockResolvedValue({ messageId: 'm', accepted: ['x'] });
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it.each([
    ['any case', 'You ASS!', 'ass'],
    ['next to punctuation', '(ass)', 'ass'],
    ['trailing * matches longer words', 'He is a scammer', 'scammer'],
    ['phrase over a line break', 'Please send\n  your password', 'send your password'],
    ['Hindi', 'यह गाली है', 'गाली'],
    ['invisible characters', 'a\u200Bss', 'ass'],
    ['full-width letters', 'ａｓｓ', 'ass'],
    ['HTML entities', 'a&#115;s', 'ass'],
  ])('TC-UNIT-EMAILF-001 blocks: %s', (_l, text, word) => { expect(findBlockedWord(text)).toBe(word); });

  it.each(['The class passed the assessment', 'Assam office', 'Your password was changed', 'गालीचा', ''])('TC-UNIT-EMAILF-002 allows "%s"', (text) => {
    expect(findBlockedWord(text)).toBeNull();
  });

  it('TC-UNIT-EMAILF-003 looks at subject, sender name, text and HTML, also when formatting splits the word', () => {
    expect(findBlockedWordInEmail({ subject: 'ass' })).toBe('ass');
    expect(findBlockedWordInEmail({ fromName: 'Ass Ltd' })).toBe('ass');
    expect(findBlockedWordInEmail({ text: 'ass' })).toBe('ass');
    expect(findBlockedWordInEmail({ html: '<p>a<b>s</b>s</p>' })).toBe('ass');
    expect(findBlockedWordInEmail({ html: '<p>send</p><p>your password</p>' })).toBe('send your password');
  });

  it('TC-UNIT-EMAILF-004 ignores HTML code the reader never sees', () => {
    expect(findBlockedWordInEmail({ html: '<style>.ass{}</style><a href="https://x.test/ass" class="ass">Hello</a><!-- ass -->' })).toBeNull();
  });

  it('TC-UNIT-EMAILF-005 switched off or empty: nothing is blocked', () => {
    applyContentFilter({ enabled: false, words: ['ass'] });
    expect(findBlockedWord('ass')).toBeNull();
    use();
    expect(findBlockedWord('ass')).toBeNull();
  });

  it('TC-UNIT-EMAILF-006 cleans the list and refuses dangerous entries', () => {
    expect(cleanWords([' Bad ', 'bad', '', 'two  words'])).toEqual({ words: ['bad', 'two words'] });
    for (const bad of ['*', 'a', 'a*', '--', 'ba*d', 'x'.repeat(81)]) expect(cleanWords([bad])).toHaveProperty('error');
    expect(cleanWords('bad')).toHaveProperty('error');
    expect(cleanWords([1])).toHaveProperty('error');
    expect(cleanWords(DEFAULT_BLOCKED_WORDS)).toEqual({ words: DEFAULT_BLOCKED_WORDS });
  });

  it('TC-UNIT-EMAILF-007 special characters in a word are plain text, not a pattern', () => {
    use('c++ (x)');
    expect(findBlockedWord('about c++ (x) here')).toBe('c++ (x)');
    expect(findBlockedWord('ccc x')).toBeNull();
  });

  it('TC-UNIT-EMAILF-008 the provider refuses a blocked email before sending; codes are exempt', async () => {
    Object.assign(process.env, { BREVO_SMTP_LOGIN: 'l', BREVO_SMTP_KEY: 'k', EMAIL_FROM_ADDRESS: 'n@test.local' });
    const p = getBrevoEmailProvider();
    const err = await p.send({ to: 'a@b.c', subject: 'ass', html: 'h' }).catch((e) => e);
    expect(err).toBeInstanceOf(BlockedContentError);
    expect(err).toBeInstanceOf(PermanentEmailError);
    expect(err.responseCode).toBe(550);
    expect(sendMail).not.toHaveBeenCalled();
    await p.send({ to: 'a@b.c', subject: 'ass', html: 'h', urgent: true });
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('TC-UNIT-EMAILF-009 a 100 KB email is checked quickly even with a full list', () => {
    use(...Array.from({ length: 2000 }, (_, i) => `blockedword${i}*`));
    const html = '<p>ordinary business text </p>'.repeat(3500);
    const t = Date.now();
    expect(findBlockedWordInEmail({ html })).toBeNull();
    expect(Date.now() - t).toBeLessThan(3000);
  });
});
