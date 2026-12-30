import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildSeoHead, injectSeo, injectBody, buildArticleBody } from '../src/services/blogSeo';

const HOME = '<!doctype html><html><head><title>Home</title><meta name="robots" content="index, follow"></head>' +
  '<body><div id="root"><div class="hero"><h1>One brain. Every team.</h1><div><p>home text</p></div></div></div>' +
  '<script type="module" src="/a.js"></script></body></html>';

describe('blog post HTML for crawlers', () => {
  test('injectBody replaces the whole root, including nested divs, and keeps what follows it', () => {
    const out = injectBody(HOME, '<main>ARTICLE</main>');
    assert.ok(out.includes('<div id="root"><main>ARTICLE</main></div><script type="module"'));
    assert.ok(!out.includes('One brain'));
  });

  test('injectBody leaves a page with no root untouched', () => {
    assert.equal(injectBody('<html><body>x</body></html>', 'y'), '<html><body>x</body></html>');
  });

  test('injectSeo leaves exactly one robots tag', () => {
    const head = buildSeoHead({ slug: 'a', title: 'A' }, { siteUrl: 'https://s.test', siteName: 'S' });
    const out = injectSeo(HOME, head);
    assert.equal((out.match(/name="robots"/g) || []).length, 1);
    assert.ok(out.includes('max-image-preview:large'));
  });

  test('buildArticleBody has one h1 (the title), sanitises scripts, and shows the article text', () => {
    const html = buildArticleBody({ title: 'T <b>', excerpt: 'Lead', content: '<h1>Dup</h1><p>Real text</p><script>alert(1)</script><img src="https://x.test/a.png" alt="a" onerror="x()">' });
    assert.equal((html.match(/<h1>/g) || []).length, 1);
    assert.ok(html.includes('<h1>T &lt;b&gt;</h1>'));
    assert.ok(html.includes('<h2>Dup</h2>') && html.includes('Real text'));
    assert.ok(!/script|onerror/i.test(html));
  });
});
