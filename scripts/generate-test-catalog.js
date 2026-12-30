#!/usr/bin/env node
/**
 * Builds tests/TEST_CASES.md — a human-readable catalogue of every automated
 * test case, keyed by its stable TC-* id, across all three layers:
 *   Unit (Jest) · Integration/API (Jest + Supertest) · E2E (Playwright)
 *
 * QA / frontend engineers use it to (a) see what's already covered and
 * (b) reuse the same TC ids in Playwright UI specs so a failure in any layer
 * maps to one documented case.
 *
 *   npm run test:catalog
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SOURCES = [
  { dir: 'tests/unit', layer: 'Unit' },
  { dir: 'tests/integration', layer: 'API (integration)' },
  { dir: 'e2e/api', layer: 'E2E (Playwright)' },
];

function walk(dir) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) return walk(rel);
    return /\.(test|spec)\.ts$/.test(e.name) ? [rel] : [];
  });
}

const CASE = /\b(it|test)(?:(\.failing|\.skip|\.only)?(\.each\([\s\S]*?\))?|(\.each\([\s\S]*?\))?(\.failing|\.skip|\.only)?)\(\s*(['"`])(TC-[A-Z0-9-]+(?:\\.|(?!\6).)*)\6/g;
const rows = [];
for (const { dir, layer } of SOURCES) {
  for (const file of walk(dir)) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    let m;
    while ((m = CASE.exec(src))) {
      const title = m[7].replace(/\\(['"`])/g, '$1').replace(/\s+/g, ' ').trim();
      const [id] = title.match(/^TC-[A-Z0-9-]+[a-z]?/);
      const tags = (title.match(/@\w+/g) || []).join(' ');
      const failing = m[2] === '.failing' || m[5] === '.failing';
      const known = failing ? (/\[GAP\]/.test(title) ? 'gap' : 'bug') : '';
      const text = title.replace(/^TC-[A-Z0-9-]+[a-z]?\s*/, '').replace(/@\w+\s*/g, '').replace(/\[(BUG|GAP)\]\s*/, '');
      const parametrised = m[3] || m[4] ? ' (parametrised)' : '';
      const module = id.split('-')[1] === 'UNIT' ? id.split('-')[2] : id.split('-')[1];
      rows.push({ id, module, layer, file, text: text + parametrised, tags, known });
    }
  }
}

rows.sort((a, b) => a.module.localeCompare(b.module) || a.id.localeCompare(b.id, undefined, { numeric: true }));
const MODULE_NAMES = {
  AUTH: 'Auth & onboarding', TEAM: 'Team', ROLE: 'Roles & permissions', MW: 'Auth middleware', SA: 'Super admin',
  MOD: 'Module catalogue', AM: 'Account managers', SHIFT: 'Shifts', ATT: 'Attendance', ATTCOR: 'Attendance corrections',
  WFH: 'Work from home', LEAVE: 'Leave', POL: 'Policies', TKT: 'Support tickets', SUP: 'Support tickets', HIRE: 'Hire services',
  LEAD: 'Leads', DEAL: 'Deals', CLIENT: 'Clients', SALES: 'Sales pipeline', FILE: 'File storage (S3)', FILECFG: 'File storage (S3)',
  NOTIF: 'Notifications', PUSH: 'Push notifications', SRCH: 'Global search', FORM: 'Website forms', APPT: 'Appointment forms',
  PUB: 'Public capture', CAT: 'Service catalog', QUO: 'Quotations', QMATH: 'Quotation maths', INV: 'Invoices & payments',
  BLOG: 'Blog', GLOS: 'Glossary', ILINK: 'Internal links', CONTACT: 'Contact inquiries', DEMO: 'Demo requests',
  SEO: 'Sitemaps', SEC: 'Security & HTTP', PLAT: 'Platform', HR: 'HR (leave / WFH / policy)', IST: 'IST date utils',
  OTP: 'OTP', PHONE: 'Phone validation', ERR: 'Error responses', HRS: 'Hours formatting', PDF: 'PDF rendering',
  EMAIL: 'Email service', S3: 'File storage (S3)', SOCK: 'Realtime (Socket.io)', FUP: 'Follow-ups', CONST: 'Constants',
  PAY: 'Payroll', EMP: 'Employees', ONB: 'Employee onboarding', HOL: 'Holidays', EXP: 'Expenses',
  PERMKEY: 'Permission keys', PM: 'Project management', REC: 'Recruitment', ROUTES: 'Route inventory (auth sweep)',
  EMAILP: 'Email provider', UPLOAD: 'File upload rules', PERF: 'Performance', BILL: 'Billing', SABILL: 'Super admin billing',
  PRICE: 'Public pricing', STGT: 'Sales targets', FSALE: 'Field sales', CDOC: 'Client documents', BRAND: 'Brand assets',
  POPUP: 'Popup forms', ENOTIF: 'Email notifications', STAFF: 'Super admin staff', ECRED: 'Email credits',
  AFF: 'Affiliate referrals', AFFB: 'Affiliate admin bridge', AIDRAFT: 'AI drafts (blog & glossary)', APPTREM: 'Appointment reminders',
  BAUTH: 'Blog authors', BLOGAUTH: 'Blog authors', BLOGAI: 'AI providers', BLOGP: 'AI prompts & progress', BLOGSCH: 'Blog scheduler',
  BLOGCAT: 'Blog categories', GLOSCAT: 'Glossary categories', CATX: 'Service catalog', EMPL: 'Employees', ENOTX: 'Email notifications',
  ENV: 'Startup env checks', ETEAM: 'Employee teams', EXPC: 'Expenses', EXPL: 'Expenses', EXPPOL: 'Expense policies',
  F16: 'Form 16', FORM16: 'Form 16', FSV: 'Field sales', FSVF: 'Field sales', GLOSX: 'Glossary', HIREX: 'Hire services',
  HOLREC: 'Holidays', ILNKX: 'Internal links', LDUP: 'Lead duplicates', LEXO: 'Board ordering (lexorank)', LOAN: 'Loans & advances',
  ONBL: 'Employee onboarding', PAYE: 'Billing engine', PAYG: 'Payment gateways', PAYR: 'Payroll', PBILL: 'Partner billing outbox',
  PCFG: 'Payroll', PERFC: 'Performance', PERFR: 'Performance', PMX: 'Project management', POPB: 'Popup forms', POPF: 'Popup forms',
  POPSEC: 'Popup forms', POPUPR: 'Popup forms', PRORATE: 'Plan-change proration', PSCORE: 'Performance scoring', QUOTA: 'Plan quotas',
  RECP: 'Recruitment', RPT: 'Payroll reports', SALC: 'Payroll', SALS: 'Payroll', SALRES: 'Payroll', STAFFMAIL: 'Super admin staff',
  STAFFX: 'Super admin staff', STAT: 'Payroll statutory rules', STGD: 'Sales targets', STGTCALC: 'Sales targets', TAXD: 'Tax declarations',
  TDS: 'Tax projection (TDS)', TFLT: 'Task filters', VIEWS: 'Saved views', GATE: 'Plan gate', SEO: 'Sitemaps & SEO',
};
for (const r of rows) r.module = MODULE_NAMES[r.module] || r.module;
rows.sort((a, b) => a.module.localeCompare(b.module) || a.id.localeCompare(b.id, undefined, { numeric: true }));
const byModule = rows.reduce((acc, r) => ((acc[r.module] ||= []).push(r), acc), {});
const known = rows.filter((r) => r.known);

let md = `# KeywordsFly CRM — Automated Test Case Catalogue\n\n`;
md += `_Generated by \`npm run test:catalog\` — do not edit by hand._\n\n`;
md += `| Layer | Cases |\n|---|---|\n`;
for (const { layer } of SOURCES) md += `| ${layer} | ${rows.filter((r) => r.layer === layer).length} |\n`;
md += `| **Total (ids)** | **${rows.length}** |\n\n`;
md += `Tags: \`@smoke\` = critical path (run on every deploy), \`@regression\` = full suite. `;
md += `Status **BUG** / **GAP** = written as \`it.failing\`: documents a confirmed defect; it turns red once the defect is fixed (then drop \`.failing\`).\n\n`;

if (known.length) {
  md += `## Known defects captured as failing tests (${known.length})\n\n| ID | Type | Description | File |\n|---|---|---|---|\n`;
  for (const r of known) md += `| ${r.id} | ${r.known.toUpperCase()} | ${r.text} | \`${r.file}\` |\n`;
  md += '\n';
}

for (const [mod, list] of Object.entries(byModule)) {
  md += `## ${mod}\n\n| ID | Layer | Test case | Tags | Status | File |\n|---|---|---|---|---|---|\n`;
  for (const r of list) {
    md += `| ${r.id} | ${r.layer} | ${r.text.replace(/\|/g, '\\|')} | ${r.tags} | ${r.known ? r.known.toUpperCase() : 'pass'} | \`${r.file}\` |\n`;
  }
  md += '\n';
}

fs.writeFileSync(path.join(ROOT, 'tests/TEST_CASES.md'), md);
console.log(`Wrote tests/TEST_CASES.md — ${rows.length} test ids (${known.length} known defects)`);
