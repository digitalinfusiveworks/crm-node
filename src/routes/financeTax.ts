import { Request, Response, Router } from 'express';
import { Types } from 'mongoose';
import { financeResponseError } from '../controllers/invoices';
import { hasModulePermission, requireAuth, requireModuleByMethod } from '../middleware/auth';
import CatalogService from '../models/CatalogService';
import Client from '../models/Client';
import Invoice from '../models/Invoice';
import {
  TaxCategory, TaxEngineSettings, TaxExemption, TaxRegistration, TaxRuleModel, TaxType, toEngineRule, type TaxActor,
} from '../models/TaxEngine';
import User from '../models/User';
import { withTaxWriteLock } from '../services/finance/taxWriteLock';
import { normalizeTaxCountry } from '../services/finance/countries';
import { FinanceError, financeActor, financeId } from '../services/finance/ledger';
import { pageOptions } from '../services/finance/reports';
import {
  DEFAULT_ROUNDING, TaxEngineError, assertNoAmbiguity, evaluateTax, hashRules, isDayKey, validateRule,
  type TaxFacts, type TaxRule,
} from '../services/finance/tax';
import { engineSettingsFields, getEngineSettings, loadRuleSet, resolveSellerRegion, toFinanceError } from '../services/finance/tax/store';

const router = Router();
// Tax Management permission: GET → Read, POST → Write, PUT → Update, DELETE → Delete.
// Publishing / retiring a rule and the simulator are mapped explicitly (publish & retire = Update; simulate = Read).
router.use(
  requireAuth,
  requireModuleByMethod('financeTax', [
    [/^\/rules\/[^/]+\/(publish|retire)$/, 'update'],
    [/^\/exemptions\/[^/]+\/(verify|revoke)$/, 'update'],
    [/^\/simulate/, 'read'],
  ]),
);
const CODE = /^[A-Z][A-Z0-9_]{1,23}$/;

function route(fn: (req: Request, res: Response, checkLease: () => Promise<void>) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      if (!['GET', 'HEAD'].includes(req.method) && req.path !== '/simulate') {
        await withTaxWriteLock(who(req).workspaceId, checkLease => fn(req, res, checkLease));
      } else {
        await fn(req, res, async () => {});
      }
    }
    catch (error) { if (!res.headersSent) financeResponseError(res, toFinanceError(error)); }
  };
}

const bad = (code: string, message: string, status = 422) => new FinanceError(status, code, message);
function who(req: Request): { workspaceId: Types.ObjectId; actor: TaxActor } {
  const a = financeActor(req);
  return { workspaceId: a.workspaceId, actor: { id: a.actorId, model: a.actorModel, name: a.actorName } };
}
function id(value: unknown, name: string) {
  const parsed = financeId(value);
  if (!parsed) throw bad('RECORD_NOT_FOUND', `${name} not found.`, 404);
  return parsed;
}
function str(value: unknown, label: string, max: number, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw bad('TAX_INVALID', `${label} is required.`);
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length > max) throw bad('TAX_INVALID', `${label} must be at most ${max} characters.`);
  return value.trim();
}
const duplicate = (error: unknown) => (error as { code?: number }).code === 11000;

// ─── Settings ───────────────────────────────────────────────────────────────
router.get('/settings', route(async (req, res) => {
  const { workspaceId } = who(req);
  const [settings, rules, registrations] = await Promise.all([
    getEngineSettings(workspaceId),
    TaxRuleModel.countDocuments({ workspaceId, status: 'published' }),
    TaxRegistration.countDocuments({ workspaceId }),
  ]);
  res.json({ ...settings, publishedRules: rules, registrations, canPublish: await hasModulePermission(req, 'financeTax', 'update') });
}));

router.put('/settings', route(async (req, res, checkLease) => {
  const { workspaceId, actor } = who(req);
  const b = req.body ?? {};
  if (!Number.isSafeInteger(b.revision) || b.revision < 0 || typeof b.enabled !== 'boolean'
    || !['exclusive', 'inclusive'].includes(b.priceBasis)
    || !['line', 'rate', 'document'].includes(b.rounding?.level) || !['half_up', 'half_even'].includes(b.rounding?.mode)) {
    throw bad('TAX_SETTINGS_INVALID', 'Invalid tax engine settings or revision.', 400);
  }
  const values = { enabled: b.enabled, priceBasis: b.priceBasis, rounding: { level: b.rounding.level, mode: b.rounding.mode } };
  const current = await getEngineSettings(workspaceId);
  if (current.revision !== b.revision) {
    throw bad('TAX_SETTINGS_STALE', 'Settings changed. Reload and review the latest version.', 409);
  }
  if (current.enabled === values.enabled && current.priceBasis === values.priceBasis
    && current.rounding.level === values.rounding.level && current.rounding.mode === values.rounding.mode) {
    res.json({ ...current, canPublish: true });
    return;
  }
  if (b.enabled && !(await TaxRuleModel.exists({ workspaceId, status: 'published' }))) {
    throw bad('TAX_NO_PUBLISHED_RULES', 'Publish at least one tax rule before turning the tax engine on.', 409);
  }
  const revision = b.revision + 1;
  try {
    await checkLease();
    const saved = await TaxEngineSettings.findOneAndUpdate(
      { workspaceId, revision: b.revision },
      { $set: { ...values, revision }, $push: { versions: { revision, actor: actor.id, at: new Date(), ...values } } },
      { upsert: b.revision === 0, returnDocument: 'after' },
    ).select(engineSettingsFields).lean();
    if (saved) { res.json({ ...saved, canPublish: true }); return; }
  } catch (error) { if (!duplicate(error)) throw error; }
  throw bad('TAX_SETTINGS_STALE', 'Settings changed. Reload and review the latest version.', 409);
}));

// ─── Types and categories ───────────────────────────────────────────────────
router.get('/types', route(async (req, res) => {
  res.json({ items: await TaxType.find({ workspaceId: who(req).workspaceId }).sort({ code: 1 }).lean() });
}));
router.post('/types', route(async (req, res) => {
  const { workspaceId, actor } = who(req);
  const code = String(req.body?.code ?? '').trim().toUpperCase();
  const label = str(req.body?.label, 'Label', 80, true)!;
  const kind = req.body?.kind ?? 'consumption';
  if (!CODE.test(code) || !['consumption', 'withholding', 'other'].includes(kind)) throw bad('TAX_INVALID', 'Use a code of 2 to 24 capital letters, digits or underscores, and a supported kind.');
  try { res.status(201).json(await TaxType.create({ workspaceId, code, label, kind, createdBy: actor })); }
  catch (error) { if (duplicate(error)) throw bad('TAX_DUPLICATE', 'That tax type already exists.', 409); throw error; }
}));

router.get('/categories', route(async (req, res) => {
  res.json({ items: await TaxCategory.find({ workspaceId: who(req).workspaceId }).sort({ code: 1 }).lean() });
}));
router.post('/categories', route(async (req, res) => {
  const { workspaceId, actor } = who(req);
  const code = String(req.body?.code ?? '').trim().toUpperCase();
  if (!CODE.test(code)) throw bad('TAX_INVALID', 'Use a code of 2 to 24 capital letters, digits or underscores.');
  try {
    res.status(201).json(await TaxCategory.create({
      workspaceId, code, label: str(req.body?.label, 'Label', 80, true), description: str(req.body?.description, 'Description', 300), createdBy: actor,
    }));
  } catch (error) { if (duplicate(error)) throw bad('TAX_DUPLICATE', 'That category already exists.', 409); throw error; }
}));
router.put('/services/:serviceId/category', route(async (req, res) => {
  const { workspaceId } = who(req);
  const serviceId = id(req.params.serviceId, 'Service');
  const raw = req.body?.taxCategoryId;
  let update: Record<string, unknown>;
  if (raw === null || raw === '' || raw === undefined) update = { $unset: { taxCategoryId: 1 } };
  else {
    const categoryId = id(raw, 'Tax category');
    if (!(await TaxCategory.exists({ _id: categoryId, workspaceId }))) throw bad('RECORD_NOT_FOUND', 'Tax category not found.', 404);
    update = { $set: { taxCategoryId: categoryId } };
  }
  const result = await CatalogService.updateOne({ _id: serviceId, workspaceId }, update);
  if (!result.matchedCount) throw bad('RECORD_NOT_FOUND', 'Service not found.', 404);
  res.json({ serviceId, taxCategoryId: raw || null });
}));

// ─── Registrations ──────────────────────────────────────────────────────────
function registrationFields(body: Record<string, any>) {
  const country = normalizeTaxCountry(String(body.country ?? ''));
  const taxType = String(body.taxType ?? '').trim().toUpperCase();
  const validFrom = body.validFrom;
  const validUntil = body.validUntil || undefined;
  if (!country) throw bad('TAX_INVALID', 'Enter a recognised country code or name.');
  if (!CODE.test(taxType)) throw bad('TAX_INVALID', 'Choose a tax type code.');
  if (!isDayKey(validFrom) || (validUntil && (!isDayKey(validUntil) || validUntil <= validFrom))) throw bad('TAX_INVALID', 'Check the validity dates: use YYYY-MM-DD, and end after the start.');
  const accountingBasis = body.accountingBasis ?? 'invoice';
  const returnFrequency = body.returnFrequency ?? '';
  if (!['invoice', 'payment'].includes(accountingBasis) || !['', 'monthly', 'quarterly', 'half_yearly', 'annual'].includes(returnFrequency)) throw bad('TAX_INVALID', 'Choose a supported accounting basis and return frequency.');
  return {
    country, taxType, validFrom, ...(validUntil ? { validUntil } : { validUntil: undefined }), accountingBasis, returnFrequency,
    region: str(body.region, 'Region', 80)?.toUpperCase(), number: str(body.number, 'Registration number', 80, true)!, label: str(body.label, 'Label', 80),
  };
}
router.get('/registrations', route(async (req, res) => {
  res.json({ items: await TaxRegistration.find({ workspaceId: who(req).workspaceId }).sort({ country: 1, validFrom: -1 }).lean() });
}));
router.post('/registrations', route(async (req, res) => {
  const { workspaceId, actor } = who(req);
  res.status(201).json(await TaxRegistration.create({ ...registrationFields(req.body ?? {}), workspaceId, createdBy: actor }));
}));
router.put('/registrations/:id', route(async (req, res) => {
  const { workspaceId, actor } = who(req);
  const saved = await TaxRegistration.findOneAndUpdate({ _id: id(req.params.id, 'Registration'), workspaceId },
    { $set: { ...registrationFields(req.body ?? {}), updatedBy: actor } }, { returnDocument: 'after', runValidators: true }).lean();
  if (!saved) throw bad('RECORD_NOT_FOUND', 'Registration not found.', 404);
  res.json(saved);
}));
router.delete('/registrations/:id', route(async (req, res) => {
  const { workspaceId } = who(req);
  const registrationId = id(req.params.id, 'Registration');
  const rules = await TaxRuleModel.find({ workspaceId, registrationId: String(registrationId) }).select('_id status').lean();
  if (rules.some(rule => rule.status === 'published')) {
    throw bad('TAX_IN_USE', 'A published rule uses this registration. Retire it first, or end the registration by date instead.', 409);
  }
  if (rules.length && await ruleUsedOnInvoices(workspaceId, rules.map(rule => String(rule._id)))) {
    throw bad('TAX_IN_USE', 'Issued invoices were taxed under this registration, so it is kept for the audit trail. End the registration by date instead.', 409);
  }
  const result = await TaxRegistration.deleteOne({ _id: registrationId, workspaceId });
  if (!result.deletedCount) throw bad('RECORD_NOT_FOUND', 'Registration not found.', 404);
  // Its draft / retired rules (none was ever used on an invoice) would be orphaned, so they go with it.
  if (rules.length) await TaxRuleModel.deleteMany({ workspaceId, _id: { $in: rules.map(rule => rule._id) } });
  res.status(204).end();
}));

/** True when any invoice's tax snapshot was produced by one of these rules. */
const ruleUsedOnInvoices = async (workspaceId: Types.ObjectId, ruleIds: string[]) =>
  !!(await Invoice.exists({ workspaceId, 'taxSnapshot.evaluation.lines.ruleId': { $in: ruleIds } }));

// ─── Rules ──────────────────────────────────────────────────────────────────
async function checkedRule(workspaceId: Types.ObjectId, body: unknown, ruleId?: string) {
  const rule = validateRule(body);
  const registration = financeId(rule.registrationId);
  if (!registration || !(await TaxRegistration.exists({ _id: registration, workspaceId }))) {
    throw bad('TAX_RULE_INVALID', 'Choose one of the workspace\'s tax registrations.');
  }
  const { id: _ignored, ...fields } = rule;
  await TaxType.updateOne({ workspaceId, code: fields.taxType }, { $setOnInsert: { label: fields.taxType, kind: 'consumption' } }, { upsert: true });
  return { fields, ruleId };
}

router.get('/rules', route(async (req, res) => {
  const { workspaceId } = who(req);
  const { page, limit } = pageOptions(req.query);
  const filter: Record<string, unknown> = { workspaceId };
  if (req.query.status) {
    if (!['draft', 'published', 'retired'].includes(String(req.query.status))) throw bad('TAX_INVALID', 'Choose a valid status.');
    filter.status = req.query.status;
  }
  if (req.query.country) filter.country = normalizeTaxCountry(String(req.query.country)) || '__none__';
  const [items, total] = await Promise.all([
    TaxRuleModel.find(filter).sort({ country: 1, effectiveFrom: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    TaxRuleModel.countDocuments(filter),
  ]);
  res.json({ items, total, page, limit });
}));
router.post('/rules', route(async (req, res) => {
  const { workspaceId, actor } = who(req);
  const { fields } = await checkedRule(workspaceId, req.body);
  const source = req.body?.source && typeof req.body.source.packId === 'string'
    ? { packId: String(req.body.source.packId).slice(0, 80), packVersion: String(req.body.source.packVersion ?? '').slice(0, 40) } : undefined;
  res.status(201).json(await TaxRuleModel.create({ ...fields, workspaceId, status: 'draft', source, createdBy: actor } as never));
}));
router.put('/rules/:id', route(async (req, res) => {
  const { workspaceId, actor } = who(req);
  const ruleId = id(req.params.id, 'Rule');
  const existing = await TaxRuleModel.findOne({ _id: ruleId, workspaceId }).lean();
  if (!existing) throw bad('RECORD_NOT_FOUND', 'Rule not found.', 404);
  if (existing.status !== 'draft') throw bad('TAX_RULE_LOCKED', 'Only draft rules can be edited. Add a new rule to change a published one.', 409);
  const { fields } = await checkedRule(workspaceId, req.body);
  const saved = await TaxRuleModel.findOneAndReplace({ _id: ruleId, workspaceId, status: 'draft' }, {
    ...fields, workspaceId, status: 'draft', source: existing.source, createdBy: existing.createdBy, updatedBy: actor, version: (existing.version ?? 1) + 1,
    createdAt: existing.createdAt,
  }, { returnDocument: 'after' }).lean();
  if (!saved) throw bad('TAX_RULE_LOCKED', 'The rule changed. Reload it and try again.', 409);
  res.json(saved);
}));
router.delete('/rules/:id', route(async (req, res) => {
  const { workspaceId } = who(req);
  const ruleId = id(req.params.id, 'Rule');
  const rule = await TaxRuleModel.findOne({ _id: ruleId, workspaceId }).select('status').lean();
  if (!rule) throw bad('RECORD_NOT_FOUND', 'Rule not found.', 404);
  if (rule.status === 'published') throw bad('TAX_RULE_LOCKED', 'Retire a published rule before deleting it.', 409);
  // A retired rule can be deleted only if no invoice was ever taxed under it; otherwise it stays for the audit trail.
  if (rule.status === 'retired' && await ruleUsedOnInvoices(workspaceId, [String(ruleId)])) {
    throw bad('TAX_RULE_LOCKED', 'Issued invoices were taxed under this rule, so it is kept for the audit trail.', 409);
  }
  await TaxRuleModel.deleteOne({ _id: ruleId, workspaceId, status: { $in: ['draft', 'retired'] } });
  res.status(204).end();
}));
router.post('/rules/:id/publish', route(async (req, res, checkLease) => {
  const { workspaceId, actor } = who(req);
  const ruleId = id(req.params.id, 'Rule');
  const rule = await TaxRuleModel.findOne({ _id: ruleId, workspaceId }).lean();
  if (!rule) throw bad('RECORD_NOT_FOUND', 'Rule not found.', 404);
  if (rule.status !== 'draft') throw bad('TAX_RULE_LOCKED', 'Only draft rules can be published.', 409);
  if (rule.source?.packId && req.body?.reviewed !== true) {
    throw bad('TAX_REVIEW_REQUIRED', 'Confirm that you reviewed this rule from the rule pack for your business before publishing it.');
  }
  const published = (await TaxRuleModel.find({ workspaceId, status: 'published' }).lean()).map(toEngineRule);
  assertNoAmbiguity([...published, toEngineRule(rule)]);
  const now = new Date();
  await checkLease();
  const saved = await TaxRuleModel.findOneAndUpdate({ _id: ruleId, workspaceId, status: 'draft' }, {
    $set: {
      status: 'published', publishedAt: now, updatedBy: actor,
      verification: { state: 'reviewed', reviewedBy: actor, reviewedAt: now, note: str(req.body?.note, 'Note', 300) },
    },
  }, { returnDocument: 'after' }).lean();
  if (!saved) throw bad('TAX_RULE_LOCKED', 'The rule changed. Reload it and try again.', 409);
  res.json(saved);
}));
router.post('/rules/:id/retire', route(async (req, res, checkLease) => {
  const { workspaceId, actor } = who(req);
  const ruleId = id(req.params.id, 'Rule');
  const settings = await getEngineSettings(workspaceId);
  if (settings.enabled && (await TaxRuleModel.countDocuments({ workspaceId, status: 'published', _id: { $ne: ruleId } })) === 0) {
    throw bad('TAX_LAST_RULE', 'This is the last published rule. Turn the tax engine off first, or publish a replacement.', 409);
  }
  await checkLease();
  const saved = await TaxRuleModel.findOneAndUpdate({ _id: ruleId, workspaceId, status: 'published' },
    { $set: { status: 'retired', retiredAt: new Date(), updatedBy: actor } }, { returnDocument: 'after' }).lean();
  if (!saved) throw bad('TAX_RULE_LOCKED', 'Only published rules can be retired.', 409);
  res.json(saved);
}));

// ─── Exemption certificates ─────────────────────────────────────────────────
function exemptionFields(body: Record<string, any>) {
  const taxTypes = Array.isArray(body.taxTypes) ? [...new Set(body.taxTypes.map((t: unknown) => String(t).trim().toUpperCase()))] as string[] : [];
  if (!taxTypes.length || taxTypes.length > 20 || taxTypes.some(t => !CODE.test(t))) throw bad('TAX_INVALID', 'Choose the tax types this certificate covers.');
  const countries = Array.isArray(body.countries) && body.countries.length
    ? [...new Set(body.countries.map((c: unknown) => normalizeTaxCountry(String(c))))] as string[] : undefined;
  if (countries?.some(c => !c)) throw bad('TAX_INVALID', 'Enter recognised country codes or names.');
  const validFrom = body.validFrom;
  const validUntil = body.validUntil || undefined;
  if (!isDayKey(validFrom) || (validUntil && (!isDayKey(validUntil) || validUntil <= validFrom))) throw bad('TAX_INVALID', 'Check the validity dates: use YYYY-MM-DD, and end after the start.');
  const evidence = body.evidenceFileId ? financeId(body.evidenceFileId) : undefined;
  if (body.evidenceFileId && !evidence) throw bad('TAX_INVALID', 'The evidence file reference is invalid.');
  return {
    taxTypes, countries, validFrom, validUntil, reasonCode: str(body.reasonCode, 'Reason code', 40, true)!.toUpperCase(),
    certificateNumber: str(body.certificateNumber, 'Certificate number', 80), issuer: str(body.issuer, 'Issuer', 120),
    notes: str(body.notes, 'Notes', 1000), ...(evidence ? { evidenceFileId: evidence } : {}),
  };
}
const exemptionView = (e: Record<string, any>, today: string) => ({
  ...e, effectiveStatus: e.status === 'verified' && e.validUntil && e.validUntil <= today ? 'expired' : e.status,
});
router.get('/exemptions', route(async (req, res) => {
  const { workspaceId } = who(req);
  const { page, limit } = pageOptions(req.query);
  const filter: Record<string, unknown> = { workspaceId };
  if (req.query.clientId) filter.clientId = id(req.query.clientId, 'Client');
  if (req.query.status) {
    if (!['pending', 'verified', 'revoked'].includes(String(req.query.status))) throw bad('TAX_INVALID', 'Choose a valid status.');
    filter.status = req.query.status;
  }
  const today = new Date().toISOString().slice(0, 10);
  const [items, total] = await Promise.all([
    TaxExemption.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    TaxExemption.countDocuments(filter),
  ]);
  res.json({ items: items.map(e => exemptionView(e, today)), total, page, limit });
}));
router.post('/exemptions', route(async (req, res) => {
  const { workspaceId, actor } = who(req);
  const clientId = id(req.body?.clientId, 'Client');
  if (!(await Client.exists({ _id: clientId, workspaceId, isDeleted: false }))) throw bad('RECORD_NOT_FOUND', 'Client not found.', 404);
  res.status(201).json(await TaxExemption.create({ ...exemptionFields(req.body ?? {}), workspaceId, clientId, status: 'pending', createdBy: actor }));
}));
router.put('/exemptions/:id', route(async (req, res) => {
  const { workspaceId } = who(req);
  const saved = await TaxExemption.findOneAndUpdate({ _id: id(req.params.id, 'Certificate'), workspaceId, status: 'pending' },
    { $set: exemptionFields(req.body ?? {}) }, { returnDocument: 'after' }).lean();
  if (!saved) throw bad('TAX_CERTIFICATE_LOCKED', 'Only certificates awaiting verification can be edited.', 409);
  res.json(saved);
}));
router.post('/exemptions/:id/verify', route(async (req, res) => {
  const { workspaceId, actor } = who(req);
  const saved = await TaxExemption.findOneAndUpdate({ _id: id(req.params.id, 'Certificate'), workspaceId, status: 'pending' },
    { $set: { status: 'verified', verifiedBy: actor, verifiedAt: new Date() } }, { returnDocument: 'after' }).lean();
  if (!saved) throw bad('TAX_CERTIFICATE_LOCKED', 'Only certificates awaiting verification can be verified.', 409);
  res.json(saved);
}));
router.post('/exemptions/:id/revoke', route(async (req, res) => {
  const { workspaceId, actor } = who(req);
  const reason = str(req.body?.reason, 'Reason', 500, true);
  const saved = await TaxExemption.findOneAndUpdate({ _id: id(req.params.id, 'Certificate'), workspaceId, status: { $in: ['pending', 'verified'] } },
    { $set: { status: 'revoked', revokedBy: actor, revokedAt: new Date(), revokedReason: reason } }, { returnDocument: 'after' }).lean();
  if (!saved) throw bad('TAX_CERTIFICATE_LOCKED', 'This certificate is already revoked.', 409);
  res.json(saved);
}));

// ─── Customer tax profile ───────────────────────────────────────────────────
router.get('/clients/:clientId/profile', route(async (req, res) => {
  const { workspaceId } = who(req);
  const client = await Client.findOne({ _id: id(req.params.clientId, 'Client'), workspaceId, isDeleted: false }).select('companyName taxProfile').lean();
  if (!client) throw bad('RECORD_NOT_FOUND', 'Client not found.', 404);
  res.json({ clientId: client._id, companyName: client.companyName, ...(client.taxProfile ?? {}) });
}));
router.put('/clients/:clientId/profile', route(async (req, res) => {
  const { workspaceId } = who(req);
  const clientId = id(req.params.clientId, 'Client');
  const b = req.body ?? {};
  const status = b.customerStatus || undefined;
  if (status && !['registered', 'unregistered', 'consumer', 'government'].includes(status)) throw bad('TAX_INVALID', 'Choose a supported customer status.');
  const taxId = str(b.taxId, 'Tax ID', 30);
  if (taxId && !/^[A-Za-z0-9][A-Za-z0-9 .\/-]{2,29}$/.test(taxId)) throw bad('TAX_INVALID', 'A tax ID uses 3 to 30 letters, digits, spaces, dots, slashes or hyphens.');
  const taxIdCountry = b.taxIdCountry ? normalizeTaxCountry(String(b.taxIdCountry)) : undefined;
  if (b.taxIdCountry && !taxIdCountry) throw bad('TAX_INVALID', 'Enter a recognised country for the tax ID.');
  const set: Record<string, unknown> = {}; const unset: Record<string, 1> = {};
  const assign = (key: string, value: unknown) => { if (value) set[`taxProfile.${key}`] = value; else unset[`taxProfile.${key}`] = 1; };
  assign('customerStatus', status); assign('taxId', taxId); assign('taxIdCountry', taxIdCountry); assign('taxIdState', taxId ? 'format_valid' : undefined);
  const saved = await Client.findOneAndUpdate({ _id: clientId, workspaceId, isDeleted: false },
    { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { returnDocument: 'after' }).select('companyName taxProfile').lean();
  if (!saved) throw bad('RECORD_NOT_FOUND', 'Client not found.', 404);
  res.json({ clientId: saved._id, companyName: saved.companyName, ...(saved.taxProfile ?? {}) });
}));

// ─── Simulator ──────────────────────────────────────────────────────────────
router.get('/simulate/tax-types', route(async (req, res) => {
  const { workspaceId } = who(req);
  const statuses: ('published' | 'draft')[] = req.query.includeDrafts === 'true' ? ['published', 'draft'] : ['published'];
  const items = await TaxRuleModel.distinct('taxType', { workspaceId, status: { $in: statuses } });
  res.json({ items: items.sort() });
}));

router.post('/simulate', route(async (req, res) => {
  const { workspaceId } = who(req);
  const b = req.body ?? {};
  const taxType = str(b.taxType, 'Tax type', 24, true);
  if (!taxType || !CODE.test(taxType)) throw bad('TAX_INVALID', 'Choose a valid tax type.');
  const settings = await getEngineSettings(workspaceId);
  const owner = await User.findById(workspaceId).select('business').lean();
  const set = await loadRuleSet(workspaceId, settings);
  let rules: TaxRule[] = set.rules;
  if (b.includeDrafts === true) {
    const drafts = await TaxRuleModel.find({ workspaceId, status: 'draft' }).lean();
    rules = [...rules, ...drafts.map(toEngineRule)];
  }
  rules = rules.filter(rule => rule.taxType === taxType);
  if (!rules.length) {
    return res.json({ ok: false, code: 'TAX_TYPE_UNAVAILABLE', message: 'There are no simulator rules for this tax type with the selected draft setting.' });
  }
  const lines = Array.isArray(b.lines) ? b.lines.slice(0, 50) : [];
  const text = (value: unknown, max = 80) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  const country = (value: unknown) => (typeof value === 'string' ? normalizeTaxCountry(value) : '');
  const regionOf = (value: unknown) => text(value).toUpperCase() || undefined;
  const date = typeof b.date === 'string' ? b.date : new Date().toISOString().slice(0, 10);
  let exemptions: TaxFacts['exemptions'] = [];
  let status = b.buyer?.status || undefined;
  let buyerTaxId = text(b.buyer?.taxId, 30) || undefined;
  if (b.clientId) {
    const clientId = id(b.clientId, 'Client');
    const [claims, client] = await Promise.all([
      TaxExemption.find({ workspaceId, clientId, status: { $in: ['pending', 'verified'] } }).lean(),
      Client.findOne({ _id: clientId, workspaceId, isDeleted: false }).select('taxProfile').lean(),
    ]);
    exemptions = claims.map(c => ({ id: String(c._id), taxTypes: c.taxTypes, countries: c.countries ?? undefined, reasonCode: c.reasonCode, validFrom: c.validFrom, validUntil: c.validUntil || undefined, status: c.status as 'pending' | 'verified' }));
    if (!client) throw bad('RECORD_NOT_FOUND', 'Client not found.', 404);
    status = status ?? client.taxProfile?.customerStatus;
    buyerTaxId = buyerTaxId ?? client?.taxProfile?.taxId;
  }
  const sellerCountry = country(b.seller?.country) || normalizeTaxCountry(owner?.business?.country ?? '');
  const ids: string[] | undefined = Array.isArray(b.seller?.registrationIds) ? b.seller.registrationIds.map(String) : undefined;
  const registrations = ids ? set.registrations.filter(r => ids.includes(r.id)) : set.registrations;
  const sellerRegion = regionOf(b.seller?.region) || resolveSellerRegion(sellerCountry, date, registrations, owner?.business?.state);
  const serviceIds = lines.map((line: Record<string, unknown>) => financeId(line?.serviceId)).filter(Boolean);
  const services = serviceIds.length ? await CatalogService.find({ workspaceId, _id: { $in: serviceIds } })
    .select('taxCategoryId').lean() : [];
  const categoryByService = new Map(services.flatMap(service => service.taxCategoryId
    ? [[String(service._id), String(service.taxCategoryId)]] : []));
  const facts: TaxFacts = {
    date, currency: /^[A-Z]{3}$/.test(String(b.currency)) ? b.currency : 'INR',
    priceBasis: b.priceBasis === 'inclusive' || b.priceBasis === 'exclusive' ? b.priceBasis : settings.priceBasis,
    rounding: b.rounding ?? settings.rounding ?? DEFAULT_ROUNDING,
    seller: {
      country: sellerCountry, ...(sellerRegion ? { region: sellerRegion } : {}), registrations,
    },
    buyer: { country: country(b.buyer?.country), ...(regionOf(b.buyer?.region) ? { region: regionOf(b.buyer?.region) } : {}),
      ...(status ? { status } : {}), ...(buyerTaxId ? { taxId: buyerTaxId } : {}) },
    ...(country(b.shipTo?.country) ? { shipTo: { country: country(b.shipTo.country), ...(regionOf(b.shipTo?.region) ? { region: regionOf(b.shipTo.region) } : {}) } } : {}),
    ...(Array.isArray(b.transactionTypes) ? { transactionTypes: b.transactionTypes.map(String).slice(0, 7) } : {}),
    ...(typeof b.exemptionId === 'string' && b.exemptionId ? { exemptionId: b.exemptionId } : {}),
    exemptions,
    lines: lines.map((l: Record<string, any>, index: number) => ({
      id: `line-${index + 1}`, quantity: Number(l.quantity), unitPrice: Number(l.unitPrice),
      discountType: l.discountType === 'amount' ? 'amount' : 'percentage', discountValue: Number(l.discountValue ?? 0),
      ...(typeof l.serviceId === 'string' && l.serviceId ? { serviceId: l.serviceId } : {}),
      taxCategoryId: typeof l.taxCategoryId === 'string' && l.taxCategoryId ? l.taxCategoryId : categoryByService.get(String(l.serviceId)),
    })),
  };
  try {
    res.json({ ok: true, rulesHash: hashRules(rules), evaluation: evaluateTax(rules, facts) });
  } catch (error) {
    if (!(error instanceof TaxEngineError)) throw error;
    res.json({ ok: false, code: error.code, message: error.message });
  }
}));

export default router;
