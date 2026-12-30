import { Request, Response } from 'express';
import mongoose from 'mongoose';
import User from '../models/User';
import EmailTemplate from '../models/EmailTemplate';
import EmailOutbox from '../models/EmailOutbox';
import EmailCreditLedger, { EMAIL_CREDIT_TRANSACTION_TYPES } from '../models/EmailCreditLedger';
import {
  CATEGORY_BY_KEY, EMAIL_TYPES, EMAIL_TYPE_BY_KEY, EmailType,
} from '../config/emailNotifications';
import { buildSettingsView } from '../services/emailNotificationService';
import {
  getEffectiveTemplate, renderTemplate, validateTemplate, appUrl, TemplateInput,
} from '../services/emailTemplateRenderer';
import { adjustCredits, getCreditSummary } from '../services/emailCreditService';
import { startOfISTDay, endOfISTDay } from '../utils/istDate';

const ws = (req: Request) => String((req as any).workspaceId);

function pageParams(req: Request, defLimit = 20) {
  const page = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? String(defLimit)), 10) || defLimit));
  return { page, limit, skip: (page - 1) * limit };
}

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** YYYY-MM-DD → start / end of that IST calendar day (same convention as GET /api/notifications). */
function parseDay(v: unknown, end = false): Date | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T12:00:00+05:30`);
  if (isNaN(d.getTime())) return null;
  return end ? endOfISTDay(d) : startOfISTDay(d);
}

// ─── Settings ───────────────────────────────────────────────────────────────

export async function getSettings(req: Request, res: Response): Promise<void> {
  try {
    const owner = await User.findById(ws(req)).select('emailNotificationSettings').lean();
    if (!owner) { res.status(404).json({ message: 'Workspace not found' }); return; }
    res.json(buildSettingsView(owner.emailNotificationSettings as any));
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to load notification settings' });
  }
}

export async function updateSettings(req: Request, res: Response): Promise<void> {
  try {
    const { categories } = req.body ?? {};
    if (!categories || typeof categories !== 'object' || Array.isArray(categories)) {
      res.status(400).json({ message: 'Body must be { categories: { <categoryKey>: { email: boolean } } }' });
      return;
    }

    const $set: Record<string, boolean> = {};
    const errors: string[] = [];
    for (const [key, value] of Object.entries(categories as Record<string, any>)) {
      const cat = CATEGORY_BY_KEY[key];
      if (!cat) { errors.push(`unknown category "${key}"`); continue; }
      if (!value || typeof value !== 'object' || typeof value.email !== 'boolean') {
        errors.push(`"${key}" must be { email: boolean }`); continue;
      }
      if (cat.locked) {
        if (value.email === false) errors.push(`"${key}" is mandatory and can't be turned off`);
        continue; // locked + true is a harmless no-op
      }
      $set[`emailNotificationSettings.${key}.email`] = value.email;
    }
    if (errors.length) { res.status(400).json({ message: errors.join('; '), errors }); return; }

    const owner = Object.keys($set).length
      ? await User.findByIdAndUpdate(ws(req), { $set }, { returnDocument: 'after' }).select('emailNotificationSettings').lean()
      : await User.findById(ws(req)).select('emailNotificationSettings').lean();
    if (!owner) { res.status(404).json({ message: 'Workspace not found' }); return; }
    res.json({ message: 'Notification settings updated', ...buildSettingsView(owner.emailNotificationSettings as any) });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to update notification settings' });
  }
}

// ─── Templates ──────────────────────────────────────────────────────────────

function templateView(type: EmailType, effective: TemplateInput & { isCustomized: boolean }, updatedAt?: Date | null) {
  const cat = CATEGORY_BY_KEY[type.category];
  return {
    emailType: type.key,
    label: type.label,
    category: { key: cat.key, label: cat.label },
    audience: type.source === 'submitter' ? 'submitter' : 'team',
    variables: type.variables,
    allowButtonUrl: !!type.allowButtonUrl,
    isCustomized: effective.isCustomized,
    subject: effective.subject,
    body: effective.body,
    buttonText: effective.buttonText,
    buttonUrl: type.allowButtonUrl ? (effective.buttonUrl ?? null) : undefined,
    defaults: type.defaults,
    updatedAt: updatedAt ?? null,
  };
}

function editableType(key: string): EmailType | null {
  const t = EMAIL_TYPE_BY_KEY[key];
  return t && t.editable ? t : null;
}

export async function listTemplates(req: Request, res: Response): Promise<void> {
  try {
    const customs = await EmailTemplate.find({ workspaceId: ws(req) }).lean();
    const byType = new Map(customs.map((c) => [c.emailType, c]));
    const category = typeof req.query.category === 'string' ? req.query.category : null;

    const templates = EMAIL_TYPES
      .filter((t) => t.editable && (!category || t.category === category))
      .map((t) => {
        const c = byType.get(t.key);
        const eff = c
          ? { subject: c.subject, body: c.body, buttonText: c.buttonText ?? '', buttonUrl: c.buttonUrl ?? null, isCustomized: true }
          : { ...t.defaults, buttonUrl: null, isCustomized: false };
        return templateView(t, eff, c?.updatedAt);
      });
    res.json({ templates });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to load email templates' });
  }
}

export async function getTemplate(req: Request, res: Response): Promise<void> {
  try {
    const type = editableType(String(req.params.emailType));
    if (!type) { res.status(404).json({ message: 'Unknown or non-editable email type' }); return; }
    const eff = await getEffectiveTemplate(ws(req), type.key);
    const custom = eff.isCustomized
      ? await EmailTemplate.findOne({ workspaceId: ws(req), emailType: type.key }).select('updatedAt').lean()
      : null;
    res.json({ template: templateView(type, eff, custom?.updatedAt) });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to load email template' });
  }
}

export async function updateTemplate(req: Request, res: Response): Promise<void> {
  try {
    const type = editableType(String(req.params.emailType));
    if (!type) { res.status(404).json({ message: 'Unknown or non-editable email type' }); return; }

    const { subject, body, buttonText, buttonUrl } = req.body ?? {};
    const input: TemplateInput = {
      subject: typeof subject === 'string' ? subject.trim() : '',
      body: typeof body === 'string' ? body : '',
      buttonText: typeof buttonText === 'string' ? buttonText.trim() : '',
      buttonUrl: typeof buttonUrl === 'string' && buttonUrl.trim() ? buttonUrl.trim() : null,
    };
    const errors = validateTemplate(type, input);
    if (errors.length) { res.status(400).json({ message: errors.join('; '), errors }); return; }

    const accountType = (req as any).accountType;
    const saved = await EmailTemplate.findOneAndUpdate(
      { workspaceId: ws(req), emailType: type.key },
      {
        $set: {
          subject: input.subject, body: input.body, buttonText: input.buttonText,
          buttonUrl: type.allowButtonUrl ? input.buttonUrl : null,
          updatedById: (req as any).userId,
          updatedByModel: accountType === 'member' ? 'TeamMember' : 'User',
        },
      },
      { upsert: true, returnDocument: 'after', runValidators: true }
    ).lean();

    res.json({
      message: 'Email template saved',
      template: templateView(type, {
        subject: saved!.subject, body: saved!.body, buttonText: saved!.buttonText ?? '',
        buttonUrl: saved!.buttonUrl ?? null, isCustomized: true,
      }, saved!.updatedAt),
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to save email template' });
  }
}

export async function resetTemplate(req: Request, res: Response): Promise<void> {
  try {
    const type = editableType(String(req.params.emailType));
    if (!type) { res.status(404).json({ message: 'Unknown or non-editable email type' }); return; }
    await EmailTemplate.deleteOne({ workspaceId: ws(req), emailType: type.key });
    res.json({
      message: 'Email template reset to default',
      template: templateView(type, { ...type.defaults, buttonUrl: null, isCustomized: false }),
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to reset email template' });
  }
}

function sampleVars(type: EmailType, workspaceName: string): Record<string, string> {
  if (type.source === 'submitter') {
    const v: Record<string, string> = {
      'submitter.name': 'Priya Sharma',
      'submitter.email': 'priya.sharma@example.com',
      'form.name': type.key.startsWith('appointment') ? 'Book a demo' : 'Contact us',
      'workspace.name': workspaceName,
      'submission.summary': 'Name: Priya Sharma\nEmail: priya.sharma@example.com\nPhone: 9876543210\nMessage: I would like to know more about your services.',
      'submission.date': new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }).format(new Date()),
    };
    if (type.key.startsWith('appointment')) {
      v['appointment.date'] = 'Monday, 5 October 2026';
      v['appointment.time'] = '10:00 am – 10:30 am';
      v['appointment.timezone'] = 'Asia/Kolkata';
    }
    return v;
  }
  return {
    'recipient.name': 'Priya Sharma',
    'workspace.name': workspaceName,
    title: type.label,
    message: `This is a sample "${type.label}" message — the real email shows the details of the record that triggered it.`,
  };
}

export async function previewTemplate(req: Request, res: Response): Promise<void> {
  try {
    const type = editableType(String(req.params.emailType));
    if (!type) { res.status(404).json({ message: 'Unknown or non-editable email type' }); return; }

    // Preview the unsaved draft in the body if given; otherwise the saved/default template.
    const eff = await getEffectiveTemplate(ws(req), type.key);
    const b = req.body ?? {};
    const draft: TemplateInput = {
      subject: typeof b.subject === 'string' ? b.subject : eff.subject,
      body: typeof b.body === 'string' ? b.body : eff.body,
      buttonText: typeof b.buttonText === 'string' ? b.buttonText : eff.buttonText,
      buttonUrl: typeof b.buttonUrl === 'string' ? (b.buttonUrl.trim() || null) : eff.buttonUrl,
    };
    const errors = validateTemplate(type, draft);
    if (errors.length) { res.status(400).json({ message: errors.join('; '), errors }); return; }

    const owner = await User.findById(ws(req)).select('name company').lean();
    const wsName = owner?.company?.name?.trim() || owner?.name || 'Your company';
    const rendered = renderTemplate(draft, sampleVars(type, wsName), {
      brandName: type.source === 'submitter' ? wsName : undefined,
      buttonUrl: type.source === 'submitter' ? null : (appUrl('/dashboard') ?? 'https://apps.cubigent.com/dashboard'),
    });
    res.json({ preview: rendered });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to render preview' });
  }
}

// ─── Credits ────────────────────────────────────────────────────────────────

export async function getCredits(req: Request, res: Response): Promise<void> {
  try {
    const summary = await getCreditSummary(ws(req));
    const workspaceId = new mongoose.Types.ObjectId(ws(req));
    const rows = await EmailOutbox.aggregate([
      { $match: { workspaceId, createdAt: { $gte: summary.periodStart } } },
      { $group: { _id: { category: '$category', status: '$status' }, count: { $sum: 1 } } },
    ]);

    const byCategory = new Map<string, any>();
    const totals = { queued: 0, sending: 0, sent: 0, failed: 0, cancelled: 0 } as Record<string, number>;
    for (const r of rows) {
      const key = r._id.category;
      if (!byCategory.has(key)) {
        byCategory.set(key, {
          category: key, label: CATEGORY_BY_KEY[key]?.label ?? key,
          chargeable: CATEGORY_BY_KEY[key]?.chargeable ?? false,
          queued: 0, sending: 0, sent: 0, failed: 0, cancelled: 0,
        });
      }
      byCategory.get(key)[r._id.status] = r.count;
      totals[r._id.status] = (totals[r._id.status] ?? 0) + r.count;
    }
    const attempted = totals.sent + totals.failed;
    res.json({
      credits: summary,
      usage: {
        periodStart: summary.periodStart,
        totals: { ...totals, deliveryRate: attempted ? Math.round((totals.sent / attempted) * 10000) / 100 : null },
        byCategory: [...byCategory.values()].sort((a, b) => b.sent - a.sent),
      },
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to load email credits' });
  }
}

export async function getCreditLedger(req: Request, res: Response): Promise<void> {
  try {
    const { page, limit, skip } = pageParams(req, 30);
    const filter: any = { workspaceId: ws(req) };
    if (typeof req.query.type === 'string') {
      if (!(EMAIL_CREDIT_TRANSACTION_TYPES as readonly string[]).includes(req.query.type)) {
        res.status(400).json({ message: `type must be one of ${EMAIL_CREDIT_TRANSACTION_TYPES.join(', ')}` }); return;
      }
      filter.type = req.query.type;
    }
    const from = parseDay(req.query.from); const to = parseDay(req.query.to, true);
    if (from || to) filter.createdAt = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };

    const [total, entries] = await Promise.all([
      EmailCreditLedger.countDocuments(filter),
      EmailCreditLedger.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    ]);
    res.json({ total, page, limit, entries });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to load credit history' });
  }
}

// ─── Email log ──────────────────────────────────────────────────────────────

const LOG_STATUSES = ['queued', 'sending', 'sent', 'failed', 'cancelled'];

export async function listLogs(req: Request, res: Response): Promise<void> {
  try {
    const { page, limit, skip } = pageParams(req, 20);
    const filter: any = { workspaceId: new mongoose.Types.ObjectId(ws(req)) };

    const { status, category, emailType, q } = req.query;
    if (typeof status === 'string' && status) {
      const list = status.split(',').filter((s) => LOG_STATUSES.includes(s));
      if (list.length) filter.status = { $in: list };
    }
    if (typeof category === 'string' && category) filter.category = { $in: category.split(',') };
    if (typeof emailType === 'string' && emailType) filter.emailType = emailType;
    if (typeof q === 'string' && q.trim()) {
      const re = new RegExp(escapeRegex(q.trim()), 'i');
      filter.$or = [{ toEmail: re }, { toName: re }, { subject: re }];
    }
    const from = parseDay(req.query.from); const to = parseDay(req.query.to, true);
    if (from || to) filter.createdAt = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };

    const [total, logs] = await Promise.all([
      EmailOutbox.countDocuments(filter),
      EmailOutbox.find(filter)
        .select('-html -text -dedupeKey -lockedAt -unsubscribeUrl')
        .sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    ]);
    res.json({
      total, page, limit,
      logs: logs.map((l) => ({
        ...l,
        categoryLabel: CATEGORY_BY_KEY[l.category]?.label ?? l.category,
        emailTypeLabel: EMAIL_TYPE_BY_KEY[l.emailType]?.label ?? l.emailType,
      })),
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to load email log' });
  }
}

export async function getLog(req: Request, res: Response): Promise<void> {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ message: 'Email not found' }); return; }
    const log = await EmailOutbox.findOne({ _id: req.params.id, workspaceId: ws(req) })
      .select('-dedupeKey -lockedAt -unsubscribeUrl').lean();
    if (!log) { res.status(404).json({ message: 'Email not found' }); return; }
    res.json({
      log: {
        ...log,
        categoryLabel: CATEGORY_BY_KEY[log.category]?.label ?? log.category,
        emailTypeLabel: EMAIL_TYPE_BY_KEY[log.emailType]?.label ?? log.emailType,
      },
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to load email' });
  }
}

// ─── SuperAdmin: view / top up a workspace's credits ────────────────────────

export async function superadminGetCredits(req: Request, res: Response): Promise<void> {
  try {
    const { workspaceId } = req.params;
    if (!mongoose.isValidObjectId(workspaceId) || !(await User.exists({ _id: workspaceId }))) {
      res.status(404).json({ message: 'Workspace not found' }); return;
    }
    res.json({ credits: await getCreditSummary(String(workspaceId)) });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to load credits' });
  }
}

export async function superadminAdjustCredits(req: Request, res: Response): Promise<void> {
  try {
    const { workspaceId } = req.params;
    if (!mongoose.isValidObjectId(workspaceId) || !(await User.exists({ _id: workspaceId }))) {
      res.status(404).json({ message: 'Workspace not found' }); return;
    }
    const amount = Number(req.body?.amount);
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : '';
    if (!Number.isInteger(amount) || amount === 0) {
      res.status(400).json({ message: 'amount must be a non-zero integer (positive to add, negative to remove)' }); return;
    }
    try {
      await adjustCredits(String(workspaceId), amount, note || (amount > 0 ? 'Credit top-up' : 'Credit correction'), (req as any).userId);
    } catch (e: any) {
      res.status(400).json({ message: e.message }); return;
    }
    res.json({ message: 'Credits adjusted', credits: await getCreditSummary(String(workspaceId)) });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to adjust credits' });
  }
}
