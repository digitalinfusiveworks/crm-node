import MarketingSettings, { IMarketingSettings } from '../../models/MarketingSettings';
import { DEFAULT_TIMEZONE, PROVIDERS } from '../../config/marketing';
import { fail } from './errors';
import { assertTimezone } from './postRules';
import { arr, bool, int, isObject, oneOf, str, strArr } from './validate';

export async function getSettings(workspaceId: string): Promise<IMarketingSettings> {
  const s = await MarketingSettings.findOneAndUpdate(
    { workspaceId },
    { $setOnInsert: { workspaceId, timezone: DEFAULT_TIMEZONE } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  );
  return s as IMarketingSettings;
}

export function publicSettings(s: IMarketingSettings) {
  const o: any = s.toObject ? s.toObject() : s;
  return {
    timezone: o.timezone, dateFormat: o.dateFormat, language: o.language,
    approval: o.approval, notifications: o.notifications, duplicateWarning: o.duplicateWarning,
    // Locked controls are reported as locked so the UI renders them disabled instead of pretending they're optional.
    messaging: { ...o.messaging, respectOptOut: true },
    ai: { ...o.ai, requireHumanReview: true },
    tracking: o.tracking ?? {}, retention: o.retention, automation: o.automation,
    pausedProviders: o.pausedProviders ?? [], savedReplies: (o.savedReplies ?? []).map((r: any) => ({ id: String(r._id), title: r.title, body: r.body })),
    locked: ['messaging.respectOptOut', 'ai.requireHumanReview'],
    version: o.version, updatedAt: o.updatedAt,
  };
}

/** Validate a settings patch and turn it into a $set. Only listed keys can ever be written. */
export function buildSettingsUpdate(patch: unknown): Record<string, any> {
  if (!isObject(patch)) return fail('VALIDATION_ERROR', 'Send the settings to change.');
  const set: Record<string, any> = {};
  const p = patch as Record<string, any>;
  if (p.timezone !== undefined) set.timezone = assertTimezone(str(p.timezone, 'timezone', { max: 64 }));
  if (p.dateFormat !== undefined) set.dateFormat = oneOf(p.dateFormat, ['DD MMM YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD'] as const, 'dateFormat');
  if (p.language !== undefined) set.language = oneOf(p.language, ['en', 'hi'] as const, 'language');
  if (isObject(p.approval) && p.approval.requireForAll !== undefined) set['approval.requireForAll'] = bool(p.approval.requireForAll, 'approval.requireForAll');
  if (isObject(p.notifications)) {
    if (p.notifications.onPublishFailure !== undefined) set['notifications.onPublishFailure'] = bool(p.notifications.onPublishFailure, 'notifications.onPublishFailure');
    if (p.notifications.onPublish !== undefined) set['notifications.onPublish'] = bool(p.notifications.onPublish, 'notifications.onPublish');
  }
  if (p.duplicateWarning !== undefined) set.duplicateWarning = bool(p.duplicateWarning, 'duplicateWarning');
  if (isObject(p.messaging)) {
    // respectOptOut is deliberately not settable: opt-outs are always honoured.
    if (p.messaging.respectOptOut === false) fail('VALIDATION_ERROR', 'Opt-out preferences are always respected and cannot be turned off.', { field: 'messaging.respectOptOut' });
    if (p.messaging.frequencyCapEnabled !== undefined) set['messaging.frequencyCapEnabled'] = bool(p.messaging.frequencyCapEnabled, 'messaging.frequencyCapEnabled');
    if (p.messaging.maxPromotional !== undefined) set['messaging.maxPromotional'] = int(p.messaging.maxPromotional, 'messaging.maxPromotional', { min: 1, max: 20 });
    if (p.messaging.windowDays !== undefined) set['messaging.windowDays'] = int(p.messaging.windowDays, 'messaging.windowDays', { min: 1, max: 90 });
  }
  if (isObject(p.ai)) {
    if (p.ai.requireHumanReview === false) fail('VALIDATION_ERROR', 'AI output must always be reviewed by a person before it is published or sent.', { field: 'ai.requireHumanReview' });
    if (p.ai.enabled !== undefined) set['ai.enabled'] = bool(p.ai.enabled, 'ai.enabled');
    if (p.ai.monthlyLimit !== undefined) set['ai.monthlyLimit'] = int(p.ai.monthlyLimit, 'ai.monthlyLimit', { min: 0, max: 100_000 });
    if (p.ai.historyDays !== undefined) set['ai.historyDays'] = int(p.ai.historyDays, 'ai.historyDays', { min: 1, max: 90 });
    if (isObject(p.ai.brandVoice)) {
      const b = p.ai.brandVoice;
      if (b.description !== undefined) set['ai.brandVoice.description'] = str(b.description, 'brandVoice.description', { required: false, max: 1000 });
      if (b.tone !== undefined) set['ai.brandVoice.tone'] = str(b.tone, 'brandVoice.tone', { required: false, max: 200 });
      if (b.dos !== undefined) set['ai.brandVoice.dos'] = strArr(b.dos, 'brandVoice.dos', { max: 10, itemMax: 200 });
      if (b.donts !== undefined) set['ai.brandVoice.donts'] = strArr(b.donts, 'brandVoice.donts', { max: 10, itemMax: 200 });
    }
  }
  if (isObject(p.tracking)) {
    if (p.tracking.utmSource !== undefined) set['tracking.utmSource'] = str(p.tracking.utmSource, 'tracking.utmSource', { required: false, max: 100 });
    if (p.tracking.utmMedium !== undefined) set['tracking.utmMedium'] = str(p.tracking.utmMedium, 'tracking.utmMedium', { required: false, max: 100 });
  }
  if (isObject(p.retention) && p.retention.messageDays !== undefined) set['retention.messageDays'] = int(p.retention.messageDays, 'retention.messageDays', { min: 30, max: 3650 });
  if (isObject(p.automation) && p.automation.globalPause !== undefined) set['automation.globalPause'] = bool(p.automation.globalPause, 'automation.globalPause');
  if (p.pausedProviders !== undefined) {
    const list = strArr(p.pausedProviders, 'pausedProviders', { max: PROVIDERS.length });
    const bad = list.find((x) => !(PROVIDERS as readonly string[]).includes(x));
    if (bad) fail('VALIDATION_ERROR', `Unknown provider "${bad}".`, { field: 'pausedProviders' });
    set.pausedProviders = [...new Set(list)];
  }
  if (p.savedReplies !== undefined) {
    const list = arr<any>(p.savedReplies, 'savedReplies', { max: 50 });
    set.savedReplies = list.map((r, i) => ({ title: str(r?.title, `savedReplies[${i}].title`, { max: 80 }), body: str(r?.body, `savedReplies[${i}].body`, { max: 1000 }) }));
  }
  if (!Object.keys(set).length) fail('VALIDATION_ERROR', 'Nothing to update.');
  return set;
}

export async function updateSettings(workspaceId: string, patch: unknown, actorId: string, expectedVersion?: number): Promise<IMarketingSettings> {
  const set = buildSettingsUpdate(patch);
  await getSettings(workspaceId);
  const filter: Record<string, any> = { workspaceId };
  if (expectedVersion !== undefined) filter.version = expectedVersion;
  const updated = await MarketingSettings.findOneAndUpdate(filter, { $set: { ...set, updatedBy: actorId }, $inc: { version: 1 } }, { returnDocument: 'after' });
  if (!updated) return fail('VERSION_CONFLICT', 'Someone else changed these settings. Reload and try again.');
  return updated as IMarketingSettings;
}
