import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { login } from '../src/controllers/auth';
import { escapeHtml, buildContextSnippet } from '../src/services/internalLinkScanner';
import { hasOpenOrder } from '../src/services/payments/couponService';

function fakeRes() {
  const out: { status?: number; body?: any } = {};
  const res: any = {
    status(code: number) { out.status = code; return res; },
    json(body: any) { out.body = body; return res; },
  };
  return { res, out };
}

describe('login rejects non-text credentials before any database lookup', () => {
  for (const [name, body] of [
    ['an operator object as the email', { email: { $ne: '' }, password: 'x' }],
    ['an operator object as the password', { email: 'a@b.com', password: { $gt: '' } }],
    ['an array as the email', { email: ['a@b.com'], password: 'x' }],
    ['a number as the password', { email: 'a@b.com', password: 123456 }],
  ] as const) {
    test(name, async () => {
      const { res, out } = fakeRes();
      await login({ body } as any, res);
      assert.equal(out.status, 400);
      assert.match(out.body.message, /must be text/);
    });
  }

  test('a missing body is a 400, not a crash', async () => {
    const { res, out } = fakeRes();
    await login({} as any, res);
    assert.equal(out.status, 400);
  });
});

describe('internal link snippets are safe to render as HTML', () => {
  test('escapeHtml neutralises markup and quotes', () => {
    assert.equal(escapeHtml(`<img src=x onerror="a('b')">&`), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;');
  });

  test('only the <mark> tags stay live', () => {
    const html = buildContextSnippet('see <script>alert(1)</script> and ', 'CRM', ' <b>tools</b>');
    assert.equal(html, 'see &lt;script&gt;alert(1)&lt;/script&gt; and <mark>CRM</mark> &lt;b&gt;tools&lt;/b&gt;');
    assert.equal((html.match(/<[^>]+>/g) || []).join(''), '<mark></mark>');
  });

  test('plain text is unchanged', () => {
    assert.equal(buildContextSnippet('the best ', 'CRM software', ' for teams'), 'the best <mark>CRM software</mark> for teams');
  });
});

describe('a coupon use is not released while its prepaid order is still open', () => {
  test('no order linked: nothing blocks the release', async () => {
    assert.equal(await hasOpenOrder({}, async () => { throw new Error('should not look up'); }), false);
  });
  test('an order created or pending at the gateway blocks it', async () => {
    assert.equal(await hasOpenOrder({ paymentIntentId: 'i1' }, async () => true), true);
  });
  test('a finished or expired order does not', async () => {
    assert.equal(await hasOpenOrder({ paymentIntentId: 'i1' }, async () => false), false);
  });
});
