/**
 * CRM Automation — turning a recipe into a stored workflow draft.
 * Database models and the template installer are stubbed, so this checks the real `createFromRecipe` →
 * `createWorkflow` → `cleanDefinition` path (what is kept, what is stripped) for every recipe without a database.
 */
import mongoose from 'mongoose';

jest.mock('../../src/models/AutomationWorkflow', () => ({ __esModule: true, default: { exists: jest.fn(async () => null), create: jest.fn(async (d: any) => ({ ...d, _id: 'wf1' })) } }));
jest.mock('../../src/services/automation/templateService', () => ({
  installStarterTemplates: jest.fn(async (_a: any, keys: string[]) => new Map(keys.map((k) => [k, new mongoose.Types.ObjectId().toString()]))),
}));

import AutomationWorkflow from '../../src/models/AutomationWorkflow';
import { installStarterTemplates } from '../../src/services/automation/templateService';
import { createFromRecipe } from '../../src/services/automation/workflowService';
import { RECIPES } from '../../src/services/automation/recipes';
import { LEAD_STATUS_OPTIONS } from '../../src/constants/leadOptions';
import { TemplateInfo, validateWorkflow } from '../../src/services/automation/rules';

const actor = { workspaceId: new mongoose.Types.ObjectId().toString(), userId: new mongoose.Types.ObjectId().toString(), userName: 'Asha', userModel: 'User' as const };
const last = <T,>(a: T[]): T => a[a.length - 1];
const stored = () => last((AutomationWorkflow.create as jest.Mock).mock.calls as any[][])[0];

describe('TC-AUTO-REC-010 createFromRecipe', () => {
  it.each(RECIPES.map((r) => [r.key, r] as const))('%s is stored as a complete, valid draft', async (_k, r) => {
    await createFromRecipe(actor, r.key);
    const w = stored();
    expect(w.status).toBe('draft');
    expect(w.recipeKey).toBe(r.key);
    expect(w.trigger.type).toBe(r.trigger.type);
    expect(w.steps.some((s: any) => s.type === 'whatsapp')).toBe(false);
    expect(JSON.stringify(w.steps)).not.toContain('templateKey');
    // every email step got a real template id from the installer
    const templates = new Map<string, TemplateInfo>();
    for (const s of w.steps.filter((x: any) => x.type === 'email')) {
      expect(mongoose.isValidObjectId(s.config.templateId)).toBe(true);
      templates.set(s.config.templateId, { id: s.config.templateId, channel: 'email', name: s.title, archived: false, subject: 'subject', body: 'body' });
    }
    // and what was stored (after the same cleaning a saved workflow goes through) passes the activation checks
    expect(validateWorkflow({ name: w.name, trigger: w.trigger, steps: w.steps }, { templates, emailReady: true, allowedStatuses: [...LEAD_STATUS_OPTIONS], memberIds: new Set() })).toEqual([]);
  });

  it('only asks the installer for the templates the recipe uses', async () => {
    await createFromRecipe(actor, 'status_not_qualified');
    const [, keys] = last((installStarterTemplates as jest.Mock).mock.calls as any[][]);
    expect(keys).toEqual(['stage_not_a_fit']);
  });

  it('does not touch the template library for a recipe with no emails', async () => {
    (installStarterTemplates as jest.Mock).mockClear();
    await createFromRecipe(actor, 'lead_assignment_notification');
    expect(installStarterTemplates).not.toHaveBeenCalled();
  });

  it('keeps the chosen forms, lead sources and name, and brings WhatsApp steps back on request', async () => {
    const a = new mongoose.Types.ObjectId().toString(); const b = new mongoose.Types.ObjectId().toString();
    await createFromRecipe(actor, 'website_form_welcome', { name: 'Pricing form — welcome', originIds: [a, b] });
    expect(stored().name).toBe('Pricing form — welcome');
    expect(stored().trigger.filters.originIds).toEqual([a, b]);

    await createFromRecipe(actor, 'ads_lead_fast_response', { sources: ['Meta Ads'] });
    expect(stored().trigger.filters.sources).toEqual(['Meta Ads']);
    await createFromRecipe(actor, 'ads_lead_fast_response');
    expect(stored().trigger.filters.sources).toEqual(['Google Ads', 'Meta Ads', 'LinkedIn Ads', 'YouTube Ads']);

    await createFromRecipe(actor, 'new_lead_engagement', { includeWhatsApp: true });
    expect(stored().steps.filter((s: any) => s.type === 'whatsapp')).toHaveLength(1);
    expect(stored().steps.find((s: any) => s.type === 'whatsapp').config.templateId).toBeNull();
  });

  it('applies the recipe\'s own exit rules and defaults', async () => {
    await createFromRecipe(actor, 'status_not_qualified');
    expect(stored().exit).toMatchObject({ onResponse: false, onStatuses: ['Converted', 'Duplicate', 'Junk Lead'] });
    await createFromRecipe(actor, 'deal_won');
    expect(stored().exit.onDealClosed).toBe(false);
    await createFromRecipe(actor, 'proposal_followup');
    expect(stored().exit.onDealClosed).toBe(true);
  });

  it('rejects an unknown recipe', async () => {
    await expect(createFromRecipe(actor, 'nope')).rejects.toMatchObject({ status: 404 });
  });
});
