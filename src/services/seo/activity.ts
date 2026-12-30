import mongoose from 'mongoose';
import SeoActivity from '../../models/SeoActivity';
import { SeoActor } from './access';

export interface ActivityInput {
  action: string;
  entityType: 'audit' | 'issue' | 'template' | 'rule' | 'schedule' | 'settings' | 'page' | 'job';
  entityId?: string;
  publicPageId?: mongoose.Types.ObjectId | string;
  summary: string;
  meta?: Record<string, any>;
}

/** Append to the SEO activity log (spec §21). Logging must never break the action it describes, so this never throws. */
export async function logActivity(actor: SeoActor | null, input: ActivityInput): Promise<void> {
  try {
    await SeoActivity.create({
      actorId: actor && mongoose.Types.ObjectId.isValid(actor.id) ? actor.id : undefined,
      actorName: actor?.name || 'System',
      actorType: actor?.type || 'system',
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      publicPageId: input.publicPageId,
      summary: input.summary.slice(0, 500),
      meta: input.meta,
    });
  } catch (err) {
    console.error('[seo/activity] could not write log entry', err);
  }
}
