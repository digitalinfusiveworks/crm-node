import mongoose from 'mongoose';
import SeoChecklistTemplate, { ISeoChecklistTemplate } from '../../models/SeoChecklistTemplate';
import SeoChecklistRule, { ISeoChecklistRule } from '../../models/SeoChecklistRule';
import { CATALOG_VERSION, RULE_CATALOG } from './ruleCatalog';
import { SEVERITY_WEIGHT } from './constants';

export const DEFAULT_TEMPLATE_NAME = 'Cubigent standard SEO checklist';

function ruleDoc(templateId: mongoose.Types.ObjectId, r: (typeof RULE_CATALOG)[number]) {
  return {
    templateId, ruleKey: r.key, name: r.name, category: r.category, description: r.description, checkMethod: r.method,
    severity: r.severity, weight: SEVERITY_WEIGHT[r.severity], applicabilityConditions: r.appliesTo || [],
    evaluationConfiguration: r.config || {}, expectedValue: r.expected, recommendedFixTemplate: r.fix,
    aliasOf: r.aliasOf || null, isEnabled: true, isCustom: false, version: 1,
  };
}

/** Add any catalogue rule the template does not have yet. Never overwrites a rule an admin has edited. */
async function addMissingRules(templateId: mongoose.Types.ObjectId): Promise<number> {
  const ops = RULE_CATALOG.map((r) => ({
    updateOne: { filter: { templateId, ruleKey: r.key }, update: { $setOnInsert: ruleDoc(templateId, r) }, upsert: true },
  }));
  const res = await SeoChecklistRule.bulkWrite(ops, { ordered: false });
  return res.upsertedCount || 0;
}

let ensured: Promise<ISeoChecklistTemplate> | null = null;

/**
 * The default template, created on first use and topped up when the built-in catalogue grows. Safe to
 * call from several requests at once (the unique default index and the upserts make it idempotent).
 */
export function ensureDefaultTemplate(): Promise<ISeoChecklistTemplate> {
  if (!ensured) {
    ensured = (async () => {
      let t = await SeoChecklistTemplate.findOne({ isDefault: true });
      if (!t) {
        try {
          t = await SeoChecklistTemplate.create({ name: DEFAULT_TEMPLATE_NAME, description: 'Built-in checks for technical SEO, on-page SEO, metadata, content, images, links and structured data.', isDefault: true, isActive: true, version: 1, catalogVersion: 0 });
        } catch (err: any) {
          if (err?.code !== 11000) throw err;
          t = await SeoChecklistTemplate.findOne({ isDefault: true });
        }
      }
      if (!t) throw new Error('Could not create the default SEO checklist');
      if ((t.catalogVersion || 0) < CATALOG_VERSION) {
        // A template seeded for the first time (catalogVersion 0) stays at version 1; only topping up an existing one is a new version.
        const existing = (t.catalogVersion || 0) > 0;
        const added = await addMissingRules(t._id as mongoose.Types.ObjectId);
        t.catalogVersion = CATALOG_VERSION;
        if (added > 0 && existing) t.version += 1;
        await t.save();
      }
      return t;
    })().catch((err) => { ensured = null; throw err; });
  }
  return ensured;
}

/** For tests and after an admin edit that must be seen immediately. */
export function resetTemplateCache(): void { ensured = null; }

/**
 * The template an audit runs with, together with its enabled rules: an active template that lists this page
 * type wins; otherwise the default. (Rules are evaluated as they stand now; the run records the template version.)
 */
export async function loadActiveRules(pageType?: string): Promise<{ template: ISeoChecklistTemplate; rules: ISeoChecklistRule[] }> {
  const fallback = await ensureDefaultTemplate();
  let template: ISeoChecklistTemplate | null = null;
  if (pageType) template = await SeoChecklistTemplate.findOne({ isActive: true, isDefault: false, pageTypes: pageType }).sort({ updatedAt: -1 });
  if (!template) template = (await SeoChecklistTemplate.findById(fallback._id)) || fallback;
  const rules = await SeoChecklistRule.find({ templateId: template._id, isEnabled: true }).sort({ category: 1, ruleKey: 1 });
  return { template, rules };
}

/** Any change to a template's rules is a new version, so each audit run records exactly which checklist it used. */
export async function bumpTemplateVersion(templateId: mongoose.Types.ObjectId | string, userId?: string): Promise<number> {
  const upd: any = { $inc: { version: 1 } };
  if (userId && mongoose.Types.ObjectId.isValid(userId)) upd.$set = { updatedBy: userId };
  const t = await SeoChecklistTemplate.findByIdAndUpdate(templateId, upd, { returnDocument: 'after' });
  resetTemplateCache();
  return t?.version ?? 0;
}
