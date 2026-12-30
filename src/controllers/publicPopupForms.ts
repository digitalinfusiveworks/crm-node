// Public Popup Forms endpoints — called by the runtime (assets/popup/popup.js)
// from customers' websites. No JWT. Every request is scoped by the
// workspace's PUBLIC key (pk_…), optionally origin-checked against the
// workspace's allowed domains, rate-limited, and never returns private
// config (CRM, notifications, webhook, stats, workspaceId).

import { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import PopupForm from '../models/PopupForm';
import PopupSettings from '../models/PopupSettings';
import PopupCampaign from '../models/PopupCampaign';
import PopupSubmission from '../models/PopupSubmission';
import PopupEvent from '../models/PopupEvent';
import {
  CLIENT_EVENT_TYPES, DEVICES, cleanText, detectBrowser, detectDevice, extractIdentity, isLikelyBot,
  isOriginAllowed, istDateKey, matchesPages, normalizeTargeting, referrerHost, validateSubmission,
} from '../config/popupForms';
import {
  audit, buildPublicPopup, contentHash, effectiveSettings, hashIp, isCampaignLive, notifySubmission,
  processSubmissionCrm, sendWebhook, verifyCaptcha,
} from '../services/popupFormService';

// ─── Runtime script ─────────────────────────────────────────────────────────

const RUNTIME_PATH = path.join(process.cwd(), 'src', 'assets', 'popup', 'popup.js');
let runtimeCache: { body: string; mtime: number } | null = null;

export function serveRuntime(_req: Request, res: Response): void {
  try {
    const stat = fs.statSync(RUNTIME_PATH);
    if (!runtimeCache || runtimeCache.mtime !== stat.mtimeMs) {
      runtimeCache = { body: fs.readFileSync(RUNTIME_PATH, 'utf8'), mtime: stat.mtimeMs };
    }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(runtimeCache.body);
  } catch (err) {
    console.error('[publicPopupForms/runtime]', err);
    res.status(500).type('application/javascript').send('/* Cubigent popup runtime unavailable */');
  }
}

// ─── Shared guards ──────────────────────────────────────────────────────────

/**
 * The CRM app's own origins (share page) are always allowed. localhost is
 * allowed only outside production — in production it would let anyone use a
 * workspace's popups from their own machine, bypassing its allowed domains.
 * (A workspace that really wants localhost can add it to its allowed domains.)
 */
export function isAppOrigin(origin: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!origin) return false;
  const own = [env.SITE_URL, env.PUBLIC_APP_URL, env.CLIENT_URL, 'https://crm.keywordsfly.com']
    .filter(Boolean).map((u) => { try { return new URL(String(u)).origin; } catch { return ''; } });
  if (own.includes(origin)) return true;
  return env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

// Boot-time reminder: in production the share page only works once the
// dashboard's address is configured (see .env.example → PUBLIC_APP_URL).
if (process.env.NODE_ENV === 'production' && !process.env.PUBLIC_APP_URL && !process.env.CLIENT_URL) {
  console.warn('[popupForms] PUBLIC_APP_URL is not set — popup share links (/p/:slug) will be refused once a workspace sets allowed domains, unless the dashboard runs on https://crm.keywordsfly.com or SITE_URL.');
}

function requestOrigin(req: Request): string {
  const origin = String(req.headers.origin || '');
  if (origin && origin !== 'null') return origin;
  const ref = String(req.headers.referer || '');
  try { return ref ? new URL(ref).origin : ''; } catch { return ''; }
}

async function loadSettingsByKey(key: unknown) {
  if (typeof key !== 'string' || !/^pk_[a-f0-9]{32}$/.test(key)) return null;
  return PopupSettings.findOne({ publicKey: key }).lean();
}

function originOk(req: Request, settings: ReturnType<typeof effectiveSettings>): boolean {
  const origin = requestOrigin(req);
  if (isAppOrigin(origin)) return true;
  return isOriginAllowed(origin || undefined, settings.publishing.allowedDomains);
}

// Per-workspace+IP submit limiter; the limit is the workspace's own setting,
// so it can't be a static rateLimit() middleware. In-memory per process —
// same trade-off as middleware/rateLimit.ts.
const submitHits = new Map<string, { count: number; resetAt: number }>();
function allowSubmit(key: string, max: number): boolean {
  const now = Date.now();
  if (submitHits.size > 20000) for (const [k, v] of submitHits) if (v.resetAt <= now) submitHits.delete(k);
  const cur = submitHits.get(key);
  const entry = !cur || cur.resetAt <= now ? { count: 0, resetAt: now + 60_000 } : cur;
  entry.count += 1;
  submitHits.set(key, entry);
  return entry.count <= max;
}

const pickStr = (body: any, ...keys: string[]) => {
  for (const k of keys) if (typeof body?.[k] === 'string') return body[k];
  return '';
};

function trackingFromBody(req: Request, body: any) {
  const ua = String(req.headers['user-agent'] || '').slice(0, 500);
  const pageUrl = cleanText(pickStr(body, 'page_url', 'pageUrl', 'source_url', 'sourceUrl'), 2000);
  let pagePath = '';
  let pageHost = '';
  try { const u = new URL(pageUrl); pagePath = u.pathname || '/'; pageHost = u.hostname; } catch { pagePath = ''; }
  const referrer = cleanText(pickStr(body, 'referrer'), 2000);
  const claimedDevice = pickStr(body, 'device');
  const visitorType = pickStr(body, 'visitor_type', 'visitorType');
  return {
    pageUrl,
    pagePath,
    landingPage: cleanText(pickStr(body, 'landing_page', 'landingPage'), 2000),
    referrer,
    referrerHost: referrerHost(referrer, pageHost),
    utmSource: cleanText(pickStr(body, 'utm_source', 'utmSource'), 200),
    utmMedium: cleanText(pickStr(body, 'utm_medium', 'utmMedium'), 200),
    utmCampaign: cleanText(pickStr(body, 'utm_campaign', 'utmCampaign'), 200),
    utmTerm: cleanText(pickStr(body, 'utm_term', 'utmTerm'), 200),
    utmContent: cleanText(pickStr(body, 'utm_content', 'utmContent'), 200),
    // The runtime measures the viewport, which is more accurate than UA
    // sniffing for tablets; fall back to the UA when it didn't say.
    device: (DEVICES as readonly string[]).includes(claimedDevice) ? claimedDevice : detectDevice(ua),
    browser: detectBrowser(ua),
    visitorType: (visitorType === 'new' || visitorType === 'returning' ? visitorType : '') as 'new' | 'returning' | '',
    visitorId: cleanText(pickStr(body, 'visitor_id', 'visitorId'), 64),
    sessionId: cleanText(pickStr(body, 'session_id', 'sessionId'), 64),
    userAgent: ua,
  };
}

/**
 * The campaign a LIVE popup belongs to: the one in its publish snapshot, not
 * the draft's. Moving a live popup to another campaign is a draft edit like
 * any other — it reaches the website only when the popup is published again.
 * (Snapshots always carry the key; the fallback covers a malformed one.)
 */
function liveCampaignId(p: { campaignId?: any; publishedConfig?: any }): string | null {
  const snap = p.publishedConfig;
  const id = snap && Object.prototype.hasOwnProperty.call(snap, 'campaignId') ? snap.campaignId : p.campaignId;
  return id ? String(id) : null;
}

/** A published popup + its live config (the publish snapshot, not the draft). */
async function loadLivePopup(popupId: string) {
  if (!mongoose.isValidObjectId(popupId)) return null;
  const p = await PopupForm.findOne({ _id: popupId, status: 'published', isDeleted: { $ne: true } }).lean();
  if (!p || !p.publishedConfig) return null;
  const campaignId = liveCampaignId(p);
  return { doc: p, campaignId, live: { ...p.publishedConfig, _id: p._id, slug: p.slug, version: p.version, campaignId } };
}

// ─── GET /config ────────────────────────────────────────────────────────────

/**
 * Everything the runtime needs for one page view: the workspace's live
 * popups (published, campaign active & in window), pre-filtered by page URL
 * and device when the runtime sends them, plus the public bits of settings.
 */
export async function getConfig(req: Request, res: Response): Promise<void> {
  try {
    const settingsDoc = await loadSettingsByKey(req.query.key);
    if (!settingsDoc) { res.status(404).json({ message: 'Unknown key' }); return; }
    const settings = effectiveSettings(settingsDoc);
    if (!originOk(req, settings)) { res.status(403).json({ message: 'This website is not allowed to load these popups' }); return; }

    const url = typeof req.query.url === 'string' ? req.query.url.slice(0, 2000) : '';
    const device = typeof req.query.device === 'string' ? req.query.device : '';

    const popups = await PopupForm.find({ workspaceId: settingsDoc.workspaceId, status: 'published', isDeleted: { $ne: true }, publishedConfig: { $ne: null } })
      .select('slug version campaignId publishedConfig').lean();
    const campaignIds = [...new Set(popups.map((p) => liveCampaignId(p)).filter(Boolean) as string[])];
    const campaigns = campaignIds.length ? await PopupCampaign.find({ _id: { $in: campaignIds }, isDeleted: { $ne: true } }).select('status startAt endAt').lean() : [];
    const campaignById = new Map(campaigns.map((c: any) => [String(c._id), c]));

    const out = [];
    for (const p of popups) {
      const campaignId = liveCampaignId(p);
      if (campaignId && !isCampaignLive(campaignById.get(campaignId))) continue;
      const live = { ...p.publishedConfig, _id: p._id, slug: p.slug, version: p.version, campaignId };
      const targeting = normalizeTargeting(live.targeting);
      if (url && !matchesPages(targeting.pages, url)) continue;
      if (device && (DEVICES as readonly string[]).includes(device) && !targeting.devices.includes(device as any)) continue;
      out.push(buildPublicPopup(live));
    }
    out.sort((a, b) => (b.displayRules.priority || 0) - (a.displayRules.priority || 0));

    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({
      settings: {
        tracking: { enabled: settings.tracking.enabled, respectDoNotTrack: settings.tracking.respectDoNotTrack },
        honeypot: settings.spam.honeypot,
        minSubmitSeconds: settings.spam.minSubmitSeconds,
        captcha: settings.spam.captcha.enabled ? { provider: settings.spam.captcha.provider, siteKey: settings.spam.captcha.siteKey } : null,
      },
      popups: out,
    });
  } catch (err) {
    console.error('[publicPopupForms/config]', err);
    res.status(500).json({ message: 'Failed to load popups' });
  }
}

/** GET /share/:slug — one published popup for the share page / QR / ?cubigent_popup=. */
export async function getSharedPopup(req: Request, res: Response): Promise<void> {
  try {
    const slug = String(req.params.slug || '').slice(0, 80);
    const p = await PopupForm.findOne({ slug, status: 'published', isDeleted: { $ne: true }, publishedConfig: { $ne: null } }).select('workspaceId slug version campaignId publishedConfig').lean();
    if (!p) { res.status(404).json({ message: 'This popup is not available' }); return; }
    // Same campaign gate as /config and /submit, so a share link never opens a
    // popup whose submissions would then be refused.
    const campaignId = liveCampaignId(p);
    if (campaignId) {
      const c = await PopupCampaign.findOne({ _id: campaignId, isDeleted: { $ne: true } }).select('status startAt endAt').lean();
      if (!isCampaignLive(c as any)) { res.status(404).json({ message: 'This popup is not available' }); return; }
    }
    const settingsDoc = await PopupSettings.findOne({ workspaceId: p.workspaceId }).lean();
    const settings = effectiveSettings(settingsDoc);
    res.setHeader('Cache-Control', 'public, max-age=30');
    res.json({
      key: settingsDoc?.publicKey || null,
      settings: {
        tracking: { enabled: settings.tracking.enabled, respectDoNotTrack: settings.tracking.respectDoNotTrack },
        honeypot: settings.spam.honeypot,
        minSubmitSeconds: settings.spam.minSubmitSeconds,
        captcha: settings.spam.captcha.enabled ? { provider: settings.spam.captcha.provider, siteKey: settings.spam.captcha.siteKey } : null,
      },
      popup: buildPublicPopup({ ...p.publishedConfig, _id: p._id, slug: p.slug, version: p.version, campaignId }),
    });
  } catch (err) {
    console.error('[publicPopupForms/share]', err);
    res.status(500).json({ message: 'Failed to load popup' });
  }
}

// ─── POST /:popupId/events ──────────────────────────────────────────────────

const STAT_FOR_EVENT: Record<string, string> = {
  viewed: 'stats.views', engaged: 'stats.engagements', form_started: 'stats.formStarts', closed: 'stats.closes',
};

export async function trackEvents(req: Request, res: Response): Promise<void> {
  try {
    const ua = String(req.headers['user-agent'] || '');
    if (isLikelyBot(ua)) { res.status(204).end(); return; }
    // sendBeacon posts text/plain — parse it ourselves.
    let body: any = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    const found = await loadLivePopup(String(req.params.popupId));
    if (!found) { res.status(404).json({ message: 'Popup not found' }); return; }
    const settingsDoc = await PopupSettings.findOne({ workspaceId: found.doc.workspaceId }).lean();
    if (!settingsDoc || pickStr(body, 'key') !== settingsDoc.publicKey) { res.status(403).json({ message: 'Invalid key' }); return; }
    const settings = effectiveSettings(settingsDoc);
    if (!originOk(req, settings)) { res.status(403).json({ message: 'Origin not allowed' }); return; }

    const batch: any[] = Array.isArray(body?.events) ? body.events.slice(0, 20) : [body];
    const now = new Date();
    const docs: any[] = [];
    const inc: Record<string, number> = {};
    for (const raw of batch) {
      const type = pickStr(raw, 'event_type', 'eventType', 'type');
      if (!(CLIENT_EVENT_TYPES as readonly string[]).includes(type)) continue;
      const t = trackingFromBody(req, { ...body, ...raw });
      if (STAT_FOR_EVENT[type]) inc[STAT_FOR_EVENT[type]] = (inc[STAT_FOR_EVENT[type]] || 0) + 1;
      const meta = raw?.metadata && typeof raw.metadata === 'object' ? raw.metadata : {};
      docs.push({
        workspaceId: found.doc.workspaceId,
        popupId: found.doc._id,
        campaignId: found.campaignId,
        popupVersion: found.doc.version,
        eventType: type,
        visitorId: t.visitorId,
        sessionId: t.sessionId,
        visitorType: t.visitorType,
        pageUrl: t.pageUrl,
        pagePath: t.pagePath,
        referrer: t.referrer,
        referrerHost: t.referrerHost,
        utmSource: t.utmSource,
        utmMedium: t.utmMedium,
        utmCampaign: t.utmCampaign,
        device: t.device,
        browser: t.browser,
        metadata: { field: cleanText(meta.field, 60) || undefined, trigger: cleanText(meta.trigger, 30) || undefined, button: cleanText(meta.button, 80) || undefined },
        dateKey: istDateKey(now),
        eventAt: now,
      });
    }
    if (!docs.length) { res.status(400).json({ message: 'No valid events' }); return; }
    // Card counters always move; the detailed event log respects the
    // workspace's tracking switch.
    if (Object.keys(inc).length) await PopupForm.updateOne({ _id: found.doc._id }, { $inc: inc });
    if (settings.tracking.enabled) await PopupEvent.insertMany(docs, { ordered: false });
    res.status(202).json({ ok: true, accepted: docs.length });
  } catch (err) {
    console.error('[publicPopupForms/events]', err);
    res.status(500).json({ message: 'Failed to record event' });
  }
}

// ─── POST /:popupId/submit ──────────────────────────────────────────────────

function successPayload(live: any) {
  const s = live.success || {};
  return { action: s.action, message: s.message, redirectUrl: s.redirectUrl, downloadUrl: s.downloadUrl, downloadLabel: s.downloadLabel, autoCloseSeconds: s.autoCloseSeconds };
}

export async function submitPopup(req: Request, res: Response): Promise<void> {
  const ip = req.ip || '';
  try {
    const found = await loadLivePopup(String(req.params.popupId));
    if (!found) { res.status(404).json({ message: 'This popup is no longer accepting submissions' }); return; }
    const { doc, live, campaignId } = found;
    const workspaceId = String(doc.workspaceId);
    const body = req.body || {};

    const settingsDoc = await PopupSettings.findOne({ workspaceId }).lean();
    if (!settingsDoc || pickStr(body, 'key') !== settingsDoc.publicKey) { res.status(403).json({ message: 'Invalid key' }); return; }
    const settings = effectiveSettings(settingsDoc);
    const reject = (reason: string, details: Record<string, any> = {}) =>
      void audit({ workspaceId, action: 'submission_rejected', entityType: 'public', entityId: doc._id as any, details: { reason, ipHash: hashIp(ip), ...details } });

    if (!originOk(req, settings)) { reject('origin', { origin: requestOrigin(req) }); res.status(403).json({ message: 'This website is not allowed to submit this popup' }); return; }

    if (!allowSubmit(`${workspaceId}:${ip}`, settings.spam.maxSubmissionsPerMinutePerIp)) {
      reject('rate_limited');
      res.setHeader('Retry-After', '60');
      res.status(429).json({ message: 'Too many submissions. Please wait a minute and try again.' });
      return;
    }

    if (campaignId) {
      const c = await PopupCampaign.findOne({ _id: campaignId, isDeleted: { $ne: true } }).select('status startAt endAt').lean();
      if (!isCampaignLive(c as any)) { res.status(404).json({ message: 'This popup is no longer accepting submissions' }); return; }
    }

    // Bot heuristics: silently "accept" so a bot can't learn which check it
    // tripped, but store nothing and trigger nothing.
    const ua = String(req.headers['user-agent'] || '');
    const honeypot = pickStr(body, '_hp', 'hp');
    const elapsedMs = Number(body._t ?? body.elapsed_ms ?? NaN);
    const tooFast = settings.spam.minSubmitSeconds > 0 && Number.isFinite(elapsedMs) && elapsedMs < settings.spam.minSubmitSeconds * 1000;
    if (isLikelyBot(ua) || (settings.spam.honeypot && honeypot) || tooFast || !Number.isFinite(elapsedMs)) {
      reject(isLikelyBot(ua) ? 'bot_user_agent' : honeypot ? 'honeypot' : 'timing', { elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : null });
      res.status(201).json({ ok: true, success: successPayload(live) });
      return;
    }

    if (settings.spam.captcha.enabled) {
      const token = pickStr(body, 'captcha_token', 'captchaToken');
      const ok = await verifyCaptcha(settings.spam.captcha.provider, settings.spam.captcha.secretKey, token, ip);
      if (!ok) { reject('captcha'); res.status(400).json({ code: 'CAPTCHA_FAILED', message: 'Please complete the CAPTCHA and try again.' }); return; }
    }

    const data = body.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : null;
    if (!data || Object.keys(data).length > 100) { res.status(400).json({ message: 'Missing submission data' }); return; }

    const fields: any[] = live.fields || [];
    const check = validateSubmission(fields, data, { blockedEmailDomains: settings.spam.blockedEmailDomains });
    if (!check.ok) { res.status(422).json({ code: 'VALIDATION_FAILED', message: 'Please fix the highlighted fields', errors: check.errors }); return; }
    if (!Object.keys(check.clean).length) { res.status(400).json({ message: 'The form is empty' }); return; }

    // Consent checkbox on the form block, if the popup requires it. The box
    // is only drawn when there is consent text, so a snapshot published with
    // "required" but no text must not block every submission.
    const formBlock = (live.content?.blocks || []).find((b: any) => b.type === 'form');
    if (formBlock?.consentRequired && String(formBlock.consentText || '').trim() && body.consent !== true) {
      res.status(422).json({ code: 'VALIDATION_FAILED', message: 'Please accept the terms to continue', errors: { _consent: 'Required' } });
      return;
    }

    // Duplicate protection: (1) same display id → idempotent; (2) same
    // content to the same popup within 10 minutes → treated as a retry.
    const clientSubmissionId = cleanText(pickStr(body, 'client_submission_id', 'clientSubmissionId'), 64);
    const hash = contentHash(String(doc._id), check.clean);
    const dup = await PopupSubmission.findOne({
      popupId: doc._id,
      $or: [
        ...(clientSubmissionId ? [{ clientSubmissionId }] : []),
        { contentHash: hash, submittedAt: { $gte: new Date(Date.now() - 10 * 60_000) } },
      ],
    }).select('_id').lean();
    if (dup) { res.status(200).json({ ok: true, duplicate: true, success: successPayload(live) }); return; }

    const t = trackingFromBody(req, body);
    const identity = extractIdentity(fields, check.clean);
    const submittedAt = new Date();
    let submission;
    try {
      submission = await PopupSubmission.create({
        workspaceId,
        popupId: doc._id,
        popupVersion: doc.version,
        campaignId,
        data: check.clean,
        fieldsSnapshot: fields.map((f) => ({ id: f.id, key: f.key, label: f.label, type: f.type, order: f.order, crmField: f.crmField, defaultCountry: f.defaultCountry || '' })),
        name: identity.name.slice(0, 200),
        email: identity.email.slice(0, 200),
        phone: identity.phone.slice(0, 40),
        company: identity.company.slice(0, 200),
        sourceUrl: t.pageUrl,
        landingPage: t.landingPage || t.pageUrl,
        referrer: t.referrer,
        referrerHost: t.referrerHost,
        utmSource: t.utmSource,
        utmMedium: t.utmMedium,
        utmCampaign: t.utmCampaign,
        utmTerm: t.utmTerm,
        utmContent: t.utmContent,
        device: t.device,
        browser: t.browser,
        visitorType: t.visitorType,
        sessionId: t.sessionId,
        visitorId: t.visitorId,
        clientSubmissionId,
        contentHash: hash,
        ipHash: hashIp(ip),
        ipAddress: settings.tracking.storeIpAddress ? ip : '',
        userAgent: t.userAgent,
        submittedAt,
      });
    } catch (err: any) {
      if (err?.code === 11000) { res.status(200).json({ ok: true, duplicate: true, success: successPayload(live) }); return; }
      throw err;
    }

    await PopupForm.updateOne({ _id: doc._id }, { $inc: { 'stats.submissions': 1 } });
    // `submitted` is only ever written here (never accepted from the
    // client), so conversions can't be inflated by a script. It follows the
    // same rules as the runtime's other events: not logged when the
    // workspace turned event tracking off, or when the visitor sent Do Not
    // Track and the workspace respects it (their view was never logged
    // either, so logging the submit alone would skew conversion).
    const dnt = settings.tracking.respectDoNotTrack && String(req.headers.dnt || '') === '1';
    if (settings.tracking.enabled && !dnt) await PopupEvent.create({
      workspaceId, popupId: doc._id, campaignId, submissionId: submission._id, popupVersion: doc.version,
      eventType: 'submitted', visitorId: t.visitorId, sessionId: t.sessionId, visitorType: t.visitorType,
      pageUrl: t.pageUrl, pagePath: t.pagePath, referrer: t.referrer, referrerHost: t.referrerHost,
      utmSource: t.utmSource, utmMedium: t.utmMedium, utmCampaign: t.utmCampaign, device: t.device, browser: t.browser,
      metadata: {}, dateKey: istDateKey(submittedAt), eventAt: submittedAt,
    }).catch((e) => console.error('[publicPopupForms/submitEvent]', e));

    // CRM runs inline (fast DB work) so the row's crmStatus is right the
    // moment it appears in the dashboard; notifications and the webhook are
    // fire-and-forget and never delay the visitor.
    const campaign = campaignId ? await PopupCampaign.findById(campaignId).select('name').lean() : null;
    const crmResult = await processSubmissionCrm({
      workspaceId,
      popup: { _id: doc._id, name: live.name || doc.name, campaignName: (campaign as any)?.name },
      crm: live.crm,
      fields,
      data: check.clean,
      tracking: { sourceUrl: t.pageUrl, referrerHost: t.referrerHost, utmSource: t.utmSource, utmMedium: t.utmMedium, utmCampaign: t.utmCampaign },
      followUpDays: live.notifications?.automation?.followUpDays || 0,
    });
    await PopupSubmission.updateOne({ _id: submission._id }, {
      $set: {
        crmStatus: crmResult.status,
        crmError: crmResult.error || '',
        leadId: crmResult.leadId || null,
        dealId: crmResult.dealId || null,
        assignedToId: crmResult.assignee?.id || null,
        assignedToModel: crmResult.assignee?.model || null,
        tags: live.crm?.tags || [],
      },
    });

    res.status(201).json({ ok: true, success: successPayload(live) });

    void notifySubmission({
      workspaceId,
      popup: { _id: doc._id, name: live.name || doc.name },
      notifications: live.notifications,
      submission: { _id: submission._id, name: identity.name, email: identity.email },
      assignee: crmResult.assignee,
      fields,
      data: check.clean,
      submittedAt,
    }).catch((e) => console.error('[publicPopupForms/notify]', e));

    const webhook = live.notifications?.automation?.webhook;
    if (webhook?.enabled && webhook.url) {
      void sendWebhook({
        workspaceId,
        popupId: doc._id,
        url: webhook.url,
        secret: webhook.secret || '',
        payload: {
          event: 'popup.submission',
          popup: { id: String(doc._id), name: live.name || doc.name, slug: doc.slug },
          submission: {
            id: String(submission._id),
            submittedAt: submittedAt.toISOString(),
            fields: fields.map((f) => ({ key: f.key, label: f.label, value: check.clean[f.id] ?? null })),
            tracking: { sourceUrl: t.pageUrl, referrer: t.referrer, utmSource: t.utmSource, utmMedium: t.utmMedium, utmCampaign: t.utmCampaign, utmTerm: t.utmTerm, utmContent: t.utmContent, device: t.device, browser: t.browser },
            crm: { status: crmResult.status, leadId: crmResult.leadId || null, dealId: crmResult.dealId || null },
          },
        },
      });
    }
  } catch (err) {
    console.error('[publicPopupForms/submit]', err);
    if (!res.headersSent) res.status(500).json({ message: 'Something went wrong. Please try again.' });
  }
}