import { test } from 'node:test';
import assert from 'node:assert/strict';
import { htmlToText } from '../src/utils/htmlText';

test('Google agenda HTML becomes readable text; plain text is untouched', () => {
  const out = htmlToText('<p dir="ltr">Hi Team,</p><ol><li>Goals</li><li>Timeline</li></ol><p>Thanks<br>Anam &amp; co</p>');
  assert.ok(!/[<>]/.test(out));
  assert.ok(out.includes('• Goals') && out.includes('Thanks\nAnam & co'));
  assert.equal(htmlToText('Compare 3 < 5 options'), 'Compare 3 < 5 options');
  assert.equal(htmlToText(undefined), '');
});
