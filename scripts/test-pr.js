/**
 * npm run test:pr: runs everything CI runs, before you push.
 *
 * Every step runs even if an earlier one failed, so you see all the problems in one go. On your own machine the
 * output is also saved in test-logs/ (git-ignored, replaced on every run); nothing is saved when CI=true.
 *
 *   npm run test:pr              all steps
 *   npm run test:pr -- jest e2e  only these steps (typecheck, node, jest, e2e)
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'test-logs');
const save = !process.env.CI;

const STEPS = [
  { name: 'typecheck', cmd: 'npm run typecheck:tests' },
  { name: 'node', cmd: 'npm run test:node' },
  { name: 'jest', cmd: `npx jest --ci --maxWorkers=50%${save ? ' --json --outputFile=test-logs/jest.json' : ''}` },
  { name: 'e2e', cmd: 'npm run test:e2e' },
];

const only = process.argv.slice(2);
const unknown = only.filter((n) => !STEPS.some((s) => s.name === n));
if (unknown.length) {
  console.error(`Unknown step: ${unknown.join(', ')}. Use: ${STEPS.map((s) => s.name).join(', ')}`);
  process.exit(2);
}

const plain = (text) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

function run(step) {
  return new Promise((resolve) => {
    console.log(`\n=== ${step.name}: ${step.cmd}\n`);
    const started = Date.now();
    const log = save ? fs.createWriteStream(path.join(dir, `${step.name}.log`)) : null;
    const child = spawn(step.cmd, { cwd: root, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      from.setEncoding('utf8');
      from.on('data', (text) => { to.write(text); if (log) log.write(plain(text)); });
    }
    let finished = false;
    const done = (ok) => {
      if (finished) return;
      finished = true;
      const result = { name: step.name, ok, seconds: Math.round((Date.now() - started) / 1000) };
      if (log) log.end(() => resolve(result)); else resolve(result);
    };
    child.on('error', (err) => { console.error(err.message); done(false); });
    child.on('close', (code) => done(code === 0));
  });
}

/** Names of the failed Jest tests, grouped by file. */
function failedJestTests() {
  try {
    const report = JSON.parse(fs.readFileSync(path.join(dir, 'jest.json'), 'utf8'));
    return report.testResults.filter((f) => f.status === 'failed').flatMap((f) => {
      const tests = f.assertionResults.filter((t) => t.status === 'failed').map((t) => `    - ${t.fullName}`);
      return [`  ${path.relative(root, f.name)}`, ...(tests.length ? tests : ['    - the file itself could not run'])];
    });
  } catch {
    return []; // Jest crashed before writing its report: jest.log has the details
  }
}

(async () => {
  if (save) {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
  }
  const results = [];
  for (const step of STEPS) if (!only.length || only.includes(step.name)) results.push(await run(step));

  const failed = results.filter((r) => !r.ok);
  const lines = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name} (${r.seconds}s)`);
  if (save && failed.some((r) => r.name === 'jest')) lines.push('', 'Failed Jest tests:', ...failedJestTests());
  lines.push('', failed.length ? 'Do not push yet: fix the failures above.' : only.length ? 'These steps passed. Run npm run test:pr without step names before pushing.' : 'All checks passed. Safe to push.');
  if (save) fs.writeFileSync(path.join(dir, 'summary.txt'), `${lines.join('\n')}\n`);
  console.log(`\n=== Summary\n\n${lines.join('\n')}`);
  if (save) console.log('\nSaved in test-logs/ (start with summary.txt).');
  process.exit(failed.length ? 1 : 0);
})();
