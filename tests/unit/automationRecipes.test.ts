/**
 * CRM Automation — the built-in recipe + starter-template library.
 * The promise being tested: pick any recipe, and (with its starter templates installed) it is ready to activate.
 */
import { RECIPES, RECIPE_BY_KEY, RECIPE_CATEGORIES, recipeCard, recipeSteps, recipeTemplateKeys } from '../../src/services/automation/recipes';
import { STARTER_BY_KEY, STARTER_TEMPLATES } from '../../src/services/automation/starterTemplates';
import { DEAL_STAGES, SAMPLE_VARS, TRIGGER_BY_TYPE, TemplateInfo, VARIABLES, extractTokens, renderVariables, unknownTokens, validateWorkflow } from '../../src/services/automation/rules';
import { LEAD_SOURCE_OPTIONS, LEAD_STATUS_OPTIONS } from '../../src/constants/leadOptions';

/** What the workspace looks like once the starter templates a recipe needs have been installed. */
const installed = (keys: string[]): Map<string, TemplateInfo> => new Map(keys.map((k) => [`id_${k}`, { id: `id_${k}`, channel: 'email' as const, name: STARTER_BY_KEY[k].name, archived: false, subject: STARTER_BY_KEY[k].subject, body: STARTER_BY_KEY[k].body }]));
const resolved = (r: (typeof RECIPES)[number], includeWhatsApp: boolean) => recipeSteps(r, includeWhatsApp).map((s) => {
  const { templateKey, ...rest } = s.config ?? {};
  return { ...s, config: templateKey ? { ...rest, templateId: `id_${templateKey}` } : rest };
});
const memberIds = new Set<string>();
const check = (r: (typeof RECIPES)[number], includeWhatsApp: boolean) => {
  const steps = resolved(r, includeWhatsApp);
  const keys = recipeTemplateKeys({ ...r, steps: recipeSteps(r, includeWhatsApp) });
  return validateWorkflow({ name: r.title, trigger: { type: r.trigger.type, config: r.trigger.config ?? {}, filters: r.trigger.filters ?? {} }, steps }, { templates: installed(keys), emailReady: true, allowedStatuses: [...LEAD_STATUS_OPTIONS], memberIds });
};

describe('TC-AUTO-REC-001 starter templates', () => {
  it('has a healthy library with unique keys and names', () => {
    expect(STARTER_TEMPLATES.length).toBeGreaterThanOrEqual(25);
    expect(new Set(STARTER_TEMPLATES.map((s) => s.key)).size).toBe(STARTER_TEMPLATES.length);
    expect(new Set(STARTER_TEMPLATES.map((s) => s.name.toLowerCase())).size).toBe(STARTER_TEMPLATES.length);
  });

  it.each(STARTER_TEMPLATES.map((s) => [s.key, s] as const))('%s uses only known variables and always has a subject and a message', (_k, s) => {
    expect(s.subject.trim().length).toBeGreaterThan(5);
    expect(s.subject.length).toBeLessThanOrEqual(250);
    expect(s.preheader.length).toBeLessThanOrEqual(200);
    expect(s.body.trim().length).toBeGreaterThan(60);
    expect(s.name.length).toBeLessThanOrEqual(120);
    expect(unknownTokens(`${s.subject} ${s.preheader} ${s.body}`)).toEqual([]);
  });

  it.each(STARTER_TEMPLATES.map((s) => [s.key, s] as const))('%s can never be blocked by an empty CRM field — rendering with no data leaves nothing unresolved', (_k, s) => {
    const empty = Object.fromEntries(VARIABLES.map((v) => [v.key, ''])) as Record<string, string>;
    for (const text of [s.subject, s.preheader, s.body]) {
      const r = renderVariables(text, empty);
      expect(r.missing).toEqual([]);
      expect(r.text).not.toMatch(/\{\{|\}\}/);
    }
  });

  it.each(STARTER_TEMPLATES.map((s) => [s.key, s] as const))('%s reads naturally with full sample data', (_k, s) => {
    const r = renderVariables(s.body, SAMPLE_VARS);
    expect(r.missing).toEqual([]);
    expect(r.text).not.toMatch(/undefined|null|\[object/);
  });

  it('only lead-facing templates can be sent from a lead; deal wording stays in deal recipes', () => {
    // Templates that mention deal variables must only be used by recipes that start from a deal.
    const dealVars = new Set(['deal_name', 'deal_value', 'deal_stage']);
    for (const r of RECIPES) {
      if (TRIGGER_BY_TYPE[r.trigger.type].record === 'deal') continue;
      for (const k of recipeTemplateKeys(r)) {
        const s = STARTER_BY_KEY[k];
        const used = extractTokens(`${s.subject} ${s.body}`).map((t) => t.key).filter((x) => dealVars.has(x));
        expect({ recipe: r.key, template: k, used }).toEqual({ recipe: r.key, template: k, used: [] });
      }
    }
  });
});

describe('TC-AUTO-REC-002 recipes', () => {
  it('offers a broad catalogue with unique keys, in known categories', () => {
    expect(RECIPES.length).toBeGreaterThanOrEqual(25);
    expect(new Set(RECIPES.map((r) => r.key)).size).toBe(RECIPES.length);
    const cats = new Set(RECIPE_CATEGORIES.map((c) => c.key));
    for (const r of RECIPES) expect(cats.has(r.category)).toBe(true);
    for (const c of RECIPE_CATEGORIES) expect(RECIPES.some((r) => r.category === c.key)).toBe(true);
  });

  it('keeps every recipe key that existed before, so saved workflows and links still resolve', () => {
    for (const k of ['new_lead_engagement', 'website_form_welcome', 'appointment_booked_confirmation', 'popup_lead_nurture', 'lead_assignment_notification', 'sales_followup_reminder', 'proposal_followup', 'inactive_lead_reactivation', 'deal_won', 'deal_lost']) expect(RECIPE_BY_KEY[k]).toBeTruthy();
  });

  it('covers every trigger the builder offers', () => {
    const used = new Set(RECIPES.map((r) => r.trigger.type));
    const missing = Object.keys(TRIGGER_BY_TYPE).filter((t) => !used.has(t));
    // lead_status_changed / deal_stage_changed are covered through their specific statuses and stages.
    expect(missing).toEqual([]);
  });

  it('covers every step type a person can add, except the manual-only ones', () => {
    const used = new Set(RECIPES.flatMap((r) => r.steps.map((s) => s.type)));
    for (const t of ['email', 'whatsapp', 'wait', 'wait_until', 'condition', 'add_tag', 'create_followup', 'add_note', 'notify_owner', 'notify_manager']) expect(used.has(t)).toBe(true);
    // assign_owner / notify_user / update_status need a person or a business-specific choice, so they stay builder-only.
  });

  it.each(RECIPES.map((r) => [r.key, r] as const))('%s: every template it names exists', (_k, r) => {
    for (const k of recipeTemplateKeys(r)) expect(STARTER_BY_KEY[k]).toBeTruthy();
    for (const s of r.steps) if (s.type === 'email') expect(s.config?.templateKey).toBeTruthy();
  });

  it.each(RECIPES.map((r) => [r.key, r] as const))('%s: is ready to activate with no WhatsApp and no manual setup', (_k, r) => {
    expect(check(r, false)).toEqual([]);
  });

  it.each(RECIPES.filter((r) => r.steps.some((s) => s.type === 'whatsapp')).map((r) => [r.key, r] as const))('%s: with WhatsApp added, the only thing left to do is choose the template', (_k, r) => {
    const issues = check(r, true);
    expect(issues.length).toBeGreaterThan(0);
    for (const i of issues) expect(i.message).toMatch(/choose a WhatsApp template/);
  });

  it.each(RECIPES.map((r) => [r.key, r] as const))('%s: triggers, statuses and stages are real', (_k, r) => {
    expect(TRIGGER_BY_TYPE[r.trigger.type]).toBeTruthy();
    const c = r.trigger.config ?? {};
    if (c.toStatus) expect((LEAD_STATUS_OPTIONS as readonly string[]).includes(c.toStatus)).toBe(true);
    if (c.toStage) expect((DEAL_STAGES as readonly string[]).includes(c.toStage)).toBe(true);
    for (const s of r.trigger.filters?.sources ?? []) expect((LEAD_SOURCE_OPTIONS as readonly string[]).includes(s)).toBe(true);
    for (const s of r.exit?.onStatuses ?? []) expect((LEAD_STATUS_OPTIONS as readonly string[]).includes(s)).toBe(true);
  });

  it.each(RECIPES.map((r) => [r.key, r] as const))('%s: step ids are unique and conditions only jump forward to a step that exists', (_k, r) => {
    const ids = r.steps.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    r.steps.forEach((s, i) => {
      for (const side of ['yes', 'no']) {
        const b = s.config?.[side];
        if (b?.action === 'goto') expect(ids.indexOf(b.to)).toBeGreaterThan(i);
      }
    });
  });

  it('a recipe that has the form/popup/booking picker says so, and only those', () => {
    for (const r of RECIPES) {
      const picksForm = ['form_submitted', 'appointment_booked', 'popup_submitted'].includes(r.trigger.type);
      expect(!!r.setup?.includes('form')).toBe(picksForm);
    }
    expect(RECIPE_BY_KEY.ads_lead_fast_response.setup).toContain('sources');
    expect(RECIPE_BY_KEY.ads_lead_fast_response.trigger.filters?.sources?.length).toBeGreaterThan(0);
  });

  it('a recipe never both stops on the status it is waiting for and starts from it', () => {
    for (const r of RECIPES.filter((x) => x.trigger.type === 'lead_status_changed')) {
      // The engine ignores the trigger status when deciding to stop, but the recipe should not rely on it silently.
      const to = r.trigger.config?.toStatus as string;
      if (['Not Qualified', 'Lost Lead'].includes(to)) expect(r.exit?.onStatuses ?? []).not.toContain(to);
    }
  });

  it('removing WhatsApp steps keeps the remaining steps intact and in order', () => {
    const r = RECIPE_BY_KEY.new_lead_engagement;
    const without = recipeSteps(r, false);
    expect(without.some((s) => s.type === 'whatsapp')).toBe(false);
    expect(without.map((s) => s.id)).toEqual(r.steps.filter((s) => s.type !== 'whatsapp').map((s) => s.id));
    expect(recipeSteps(r, true).length).toBe(r.steps.length);
  });

  it('recipe cards describe what the gallery needs without leaking template bodies', () => {
    const c = recipeCard(RECIPE_BY_KEY.form_quote_request);
    expect(c).toMatchObject({ key: 'form_quote_request', category: 'Forms & bookings', setup: ['form'], supportsWhatsApp: false });
    expect(c.templates.map((t) => t.name)).toContain('Form — quote request received');
    expect(JSON.stringify(c)).not.toContain('Hi {{first_name');
    expect(recipeCard(RECIPE_BY_KEY.new_lead_engagement)).toMatchObject({ supportsWhatsApp: true, channels: ['email', 'whatsapp'] });
    expect(recipeCard(RECIPE_BY_KEY.new_lead_engagement).stepCount).toBe(RECIPE_BY_KEY.new_lead_engagement.steps.length - 1);
  });

  it('every recipe fits inside the engine limits', () => {
    for (const r of RECIPES) {
      expect(r.steps.length).toBeLessThanOrEqual(40);
      expect(recipeCard(r).spanDays).toBeLessThanOrEqual(365);
    }
  });
});
