/** The provider-readiness document lists each provider's capabilities; it must equal the capability registry (backlog 146). */
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { PROVIDER_CEILING } from '../../../src/config/marketing';

test('PROVIDER_READINESS.md lists exactly the capabilities the code allows for every provider', () => {
  const doc = fs.readFileSync(path.join(__dirname, '../../../Documents/marketing/PROVIDER_READINESS.md'), 'utf8');
  const table = doc.split('\n').filter((l) => /^\| (facebook|instagram|whatsapp|linkedin|x|tiktok|youtube|google_analytics|sandbox) \|/.test(l));
  assert.equal(table.length, Object.keys(PROVIDER_CEILING).length, 'every provider is in the table');
  for (const line of table) {
    const [, provider, caps] = line.split('|').map((c) => c.trim());
    const documented = caps.startsWith('all') ? PROVIDER_CEILING.sandbox : caps.split(',').map((c) => c.trim());
    assert.deepEqual([...documented].sort(), [...(PROVIDER_CEILING as any)[provider]].sort(), `${provider}: the document and the registry disagree`);
  }
});
