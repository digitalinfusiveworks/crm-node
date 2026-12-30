import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { seedStatusesFor, normalizeTaskStatuses, PROJECT_TEMPLATES } from '../src/config/projectTemplates';

// Every template's seed must be a board the column validator would accept, so
// a project created with the defaults can always be saved again from Settings.
for (const template of PROJECT_TEMPLATES) {
  test(`${template} template seed is a valid board`, () => {
    const result = normalizeTaskStatuses(seedStatusesFor(template));
    assert.ok(result.ok, result.ok ? '' : result.message);
  });
}

test('IT template has the agreed workflow columns, in order', () => {
  assert.deepEqual(
    seedStatusesFor('it').map((s) => `${s.key}|${s.label}|${s.category}|${s.order}`),
    [
      'backlog|Backlog|todo|0', 'proposed|Proposed|todo|1',
      'in_progress|In Progress|in_progress|2', 'in_review|In Review|in_progress|3',
      'qa_done|QA Done|in_progress|4', 'in_stage|In Stage|in_progress|5',
      'in_prod|In Prod|done|6', 'cancelled|Cancelled|done|7', 'completed|Completed|done|8',
    ],
  );
});

// crm-front keeps a mirror of these presets (TEMPLATE_PRESETS in
// src/pages/dashboard/projects/lib.js) for the setup popup's preview and its
// "Customise" starting point. Check it hasn't drifted when the repo is there.
test('crm-front TEMPLATE_PRESETS mirror matches the backend seeds', (t) => {
  const libPath = path.resolve(__dirname, '../../crm-front/src/pages/dashboard/projects/lib.js');
  if (!fs.existsSync(libPath)) { t.skip('crm-front not checked out next to the backend'); return; }
  const lib = fs.readFileSync(libPath, 'utf8');
  for (const template of PROJECT_TEMPLATES) {
    const block = lib.match(new RegExp(`\\b${template}: \\[([\\s\\S]*?)\\]`));
    assert.ok(block, `TEMPLATE_PRESETS.${template} not found in lib.js`);
    const front = [...block![1].matchAll(/label: "([^"]+)",\s*color: "([^"]+)",\s*category: "([^"]+)"/g)]
      .map((m) => `${m[1]}|${m[2]}|${m[3]}`);
    const back = seedStatusesFor(template).map((s) => `${s.label}|${s.color}|${s.category}`);
    assert.deepEqual(front, back, `crm-front TEMPLATE_PRESETS.${template} drifted from the backend seed`);
  }
});