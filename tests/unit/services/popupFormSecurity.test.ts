/**
 * Security helpers in services/popupFormService: custom-HTML sanitising,
 * CAPTCHA verification, hashing, and webhook delivery (HMAC signature,
 * no redirects, private-address DNS block) — no network, no database.
 */
import https from 'https';
import dns from 'dns';
import { EventEmitter } from 'events';
import crypto from 'crypto';
import PopupAuditLog from '../../../src/models/PopupAuditLog';
import { sanitizeCustomHtml, verifyCaptcha, hashIp, contentHash, sendWebhook } from '../../../src/services/popupFormService';

let auditSpy: jest.SpyInstance;
beforeEach(() => { auditSpy = jest.spyOn(PopupAuditLog, 'create').mockResolvedValue({} as any); });
afterEach(() => jest.restoreAllMocks());
const flush = () => new Promise((r) => setImmediate(r));

describe('popupFormService — sanitizeCustomHtml', () => {
  it('TC-UNIT-POPSEC-001 strips scripts, handlers, javascript: URLs, iframes, forms and @import', () => {
    const out = sanitizeCustomHtml(`
      <div onclick="steal()" style="color:red">Hi <a href="javascript:alert(1)">x</a><a href="https://ok.test">ok</a></div>
      <script>alert(1)</script><iframe src="https://evil.test"></iframe><form><input></form>
      <img src="data:image/svg+xml,x" srcdoc="x"><p style="background:url(javascript:alert(1))">p</p>
      <style>@import url(https://evil.test/x.css); .a{color:blue}</style>`);
    expect(out).not.toMatch(/script|onclick|javascript:|iframe|<form|<input|srcdoc|@import/i);
    expect(out).toContain('href="https://ok.test"');
    expect(out).toContain('.a{color:blue}');
    expect(out).toContain('style="color:red"');
    expect(sanitizeCustomHtml('')).toBe('');
  });
});

describe('popupFormService — CAPTCHA & hashing', () => {
  it('TC-UNIT-POPSEC-010 verifyCaptcha: missing inputs, success, low reCAPTCHA score, failures', async () => {
    const fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    expect(await verifyCaptcha('turnstile', '', 'tok')).toBe(false);
    expect(await verifyCaptcha('turnstile', 'sec', '')).toBe(false);
    fetchMock.mockResolvedValueOnce({ json: async () => ({ success: true }) });
    expect(await verifyCaptcha('turnstile', 'sec', 'tok', '1.2.3.4')).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toContain('challenges.cloudflare.com');
    expect(String(fetchMock.mock.calls[0][1].body)).toContain('remoteip=1.2.3.4');
    fetchMock.mockResolvedValueOnce({ json: async () => ({ success: true, score: 0.2 }) });
    expect(await verifyCaptcha('recaptcha', 'sec', 'tok')).toBe(false);
    expect(fetchMock.mock.calls[1][0]).toContain('google.com/recaptcha');
    fetchMock.mockResolvedValueOnce({ json: async () => ({ success: true, score: 0.9 }) });
    expect(await verifyCaptcha('recaptcha', 'sec', 'tok')).toBe(true);
    fetchMock.mockResolvedValueOnce({ json: async () => ({ success: false }) });
    expect(await verifyCaptcha('recaptcha', 'sec', 'tok')).toBe(false);
    // On a network error the 5 s abort timer is never cleared (no finally) — clear it here.
    jest.useFakeTimers();
    fetchMock.mockRejectedValueOnce(new Error('down'));
    expect(await verifyCaptcha('turnstile', 'sec', 'tok')).toBe(false);
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('TC-UNIT-POPSEC-011 hashIp / contentHash are stable, key-order independent and truncated', () => {
    expect(hashIp('')).toBe('');
    expect(hashIp('1.2.3.4')).toHaveLength(32);
    expect(hashIp('1.2.3.4')).toBe(hashIp('1.2.3.4'));
    expect(contentHash('p1', { b: 2, a: 1 })).toBe(contentHash('p1', { a: 1, b: 2 }));
    expect(contentHash('p1', { a: 1 })).not.toBe(contentHash('p2', { a: 1 }));
    expect(contentHash('p1', { a: 1 })).toHaveLength(40);
  });
});

describe('popupFormService — sendWebhook', () => {
  /** Fake https.request that runs the module's DNS guard and answers with `status`. */
  function fakeHttps(status: number, addresses: Array<{ address: string; family: number }>) {
    const sent: any = {};
    jest.spyOn(dns, 'lookup').mockImplementation(((_h: string, _o: any, cb: any) => cb(null, addresses)) as any);
    jest.spyOn(https, 'request').mockImplementation(((url: string, opts: any, onRes: any) => {
      const req: any = new EventEmitter();
      req.destroy = (e: Error) => req.emit('error', e);
      req.end = (body: string) => {
        sent.url = url; sent.headers = opts.headers; sent.body = body;
        opts.lookup('hooks.example.com', {}, (err: any, address: string) => {
          if (err) { req.emit('error', err); return; }
          sent.address = address;
          onRes({ statusCode: status, resume: () => {} });
        });
      };
      return req;
    }) as any);
    return sent;
  }

  it('TC-UNIT-POPSEC-020 posts signed JSON to a public host; nothing is audited on success', async () => {
    const sent = fakeHttps(204, [{ address: '93.184.216.34', family: 4 }]);
    await sendWebhook({ workspaceId: '65f0a0a0a0a0a0a0a0a0a0a0', popupId: 'p', url: 'https://hooks.example.com/in', secret: 's3cret', payload: { email: 'a@b.test' } });
    expect(sent.address).toBe('93.184.216.34');
    expect(sent.headers['X-Cubigent-Event']).toBe('popup.submission');
    expect(sent.headers['X-Cubigent-Signature']).toBe('sha256=' + crypto.createHmac('sha256', 's3cret').update(sent.body).digest('hex'));
    await flush();
    expect(auditSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['a redirect', 302, [{ address: '93.184.216.34', family: 4 }], /redirects are not followed/],
    ['a server error', 500, [{ address: '93.184.216.34', family: 4 }], /HTTP 500/],
    ['DNS that resolves to a private address', 200, [{ address: '10.0.0.7', family: 4 }], /private address \(10\.0\.0\.7\)/],
  ])('TC-UNIT-POPSEC-021 %s is recorded as a failed webhook', async (_l, status, addrs, msg) => {
    fakeHttps(status as number, addrs as any);
    await sendWebhook({ workspaceId: '65f0a0a0a0a0a0a0a0a0a0a0', popupId: 'p', url: 'https://hooks.example.com/in', secret: '', payload: {} });
    await flush();
    expect(auditSpy).toHaveBeenCalled();
    expect(JSON.stringify(auditSpy.mock.calls[0][0])).toMatch(msg);
  });

  it('TC-UNIT-POPSEC-022 an internal URL is refused before any request is made', async () => {
    const req = jest.spyOn(https, 'request');
    await sendWebhook({ workspaceId: '65f0a0a0a0a0a0a0a0a0a0a0', popupId: 'p', url: 'https://localhost/hook', secret: 'x', payload: {} });
    await flush();
    expect(req).not.toHaveBeenCalled();
    expect(JSON.stringify(auditSpy.mock.calls[0][0])).toMatch(/internal/);
  });
});
