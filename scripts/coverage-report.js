#!/usr/bin/env node
/**
 * Combined line coverage across BOTH test runners:
 *   - Jest (unit + integration)      → coverage/coverage-final.json  (npm run test:coverage)
 *   - node:test suites (tests/*.ts)  → coverage/node.lcov            (npm run test:node:coverage)
 * A line counts as covered if either runner executed it. The denominator is
 * Jest's line map, which spans every file in collectCoverageFrom.
 *
 *   node scripts/coverage-report.js [--min 90] [--top 25]
 * Exits 1 when --min is given and combined line coverage is below it.
 */
const fs = require('fs');
const path = require('path');
const libCoverage = require('istanbul-lib-coverage');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? Number(args[i + 1]) : dflt; };
const min = opt('--min', null);
const top = opt('--top', 20);

const jestFile = path.join(ROOT, 'coverage/coverage-final.json');
const lcovFile = path.join(ROOT, 'coverage/node.lcov');
if (!fs.existsSync(jestFile)) { console.error('Missing coverage/coverage-final.json — run `npm run test:coverage` first.'); process.exit(2); }

const map = libCoverage.createCoverageMap(JSON.parse(fs.readFileSync(jestFile, 'utf8')));
const nodeHits = {};
if (fs.existsSync(lcovFile)) {
  let cur = null;
  for (const line of fs.readFileSync(lcovFile, 'utf8').split('\n')) {
    if (line.startsWith('SF:')) cur = nodeHits[path.relative(ROOT, path.resolve(ROOT, line.slice(3)))] = new Set();
    else if (line.startsWith('DA:') && cur) { const [n, hits] = line.slice(3).split(','); if (Number(hits) > 0) cur.add(n); }
  }
} else console.warn('No coverage/node.lcov — node:test coverage not included (run `npm run test:node:coverage`).');

let total = 0, jestCovered = 0, combined = 0;
const rows = [];
const dirs = {};
for (const file of map.files()) {
  const rel = path.relative(ROOT, file);
  const lines = map.fileCoverageFor(file).getLineCoverage();
  const extra = nodeHits[rel] || new Set();
  let t = 0, j = 0, c = 0;
  for (const [n, hits] of Object.entries(lines)) { t++; if (hits > 0) j++; if (hits > 0 || extra.has(n)) c++; }
  total += t; jestCovered += j; combined += c;
  rows.push({ rel, t, c });
  const dir = rel.split(path.sep).slice(0, 2).join('/').replace(/\.ts$/, '');
  (dirs[dir] ||= { t: 0, c: 0 }); dirs[dir].t += t; dirs[dir].c += c;
}
const pct = (c, t) => (t ? (100 * c) / t : 100).toFixed(2);
console.log(`\nLine coverage — Jest only: ${pct(jestCovered, total)}%   Jest + node:test: ${pct(combined, total)}%   (${combined}/${total} lines)\n`);
console.log('By folder:');
for (const [d, v] of Object.entries(dirs).sort()) console.log(`  ${d.padEnd(22)} ${pct(v.c, v.t).padStart(6)}%  ${String(v.t - v.c).padStart(6)} uncovered`);
console.log(`\nLargest gaps (uncovered lines):`);
for (const r of rows.sort((a, b) => (b.t - b.c) - (a.t - a.c)).slice(0, top)) console.log(`  ${String(r.t - r.c).padStart(6)}  ${pct(r.c, r.t).padStart(6)}%  ${r.rel}`);
if (min != null && Number(pct(combined, total)) < min) { console.error(`\nCombined line coverage ${pct(combined, total)}% is below --min ${min}%`); process.exit(1); }
