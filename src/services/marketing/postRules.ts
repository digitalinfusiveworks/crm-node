import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import {
  ContentType, LIMITS, PostStatus, Provider, ProviderCapability, TargetStatus,
} from '../../config/marketing';
import { MarketingError } from './errors';

/**
 * Pure post rules: lifecycle, per-channel validation, scheduling. No database,
 * no network — controllers and workers call these so the rules are enforced the
 * same way everywhere and can be tested exhaustively.
 */

// ── Lifecycle ───────────────────────────────────────────────────────────────
export const POST_TRANSITIONS: Record<PostStatus, PostStatus[]> = {
  draft:               ['pending_approval', 'approved', 'scheduled', 'publishing', 'cancelled'],
  pending_approval:    ['approved', 'draft', 'cancelled'],
  approved:            ['scheduled', 'publishing', 'draft', 'cancelled'],
  scheduled:           ['publishing', 'draft', 'cancelled', 'scheduled'],
  publishing:          ['published', 'partially_published', 'failed', 'scheduled'],
  failed:              ['scheduled', 'publishing', 'draft', 'cancelled'],
  partially_published: ['scheduled', 'publishing'],
  published:           [],
  cancelled:           ['draft'],
};
export const canTransition = (from: PostStatus, to: PostStatus): boolean => POST_TRANSITIONS[from]?.includes(to) ?? false;

export function assertTransition(from: PostStatus, to: PostStatus): void {
  if (from === 'published') throw new MarketingError('POST_ALREADY_PUBLISHED', 'This post is already published and can no longer be changed.');
  if (!canTransition(from, to)) {
    throw new MarketingError('INVALID_STATE', `A post that is "${from.replace('_', ' ')}" cannot move to "${to.replace('_', ' ')}".`, { from, to });
  }
}

/** Statuses in which the content itself may still be edited. */
export const EDITABLE_STATUSES: PostStatus[] = ['draft', 'pending_approval', 'approved', 'scheduled', 'failed', 'partially_published'];
export const isEditable = (s: PostStatus): boolean => EDITABLE_STATUSES.includes(s);

/** Statuses from which a post may be cancelled — i.e. before the provider has been asked to publish. */
export const isCancellable = (s: PostStatus): boolean => ['draft', 'pending_approval', 'approved', 'scheduled', 'failed'].includes(s);

export interface TargetLike { status: TargetStatus }

/**
 * The post's status follows from its targets. One channel succeeding while another
 * fails is `partially_published`; only the failed target is ever retried.
 */
export function derivePostStatus(targets: TargetLike[]): PostStatus {
  if (!targets.length) return 'draft';
  const s = targets.map((t) => t.status);
  const published = s.filter((x) => x === 'published').length;
  const failed = s.filter((x) => x === 'failed').length;
  const active = s.filter((x) => x === 'pending' || x === 'scheduled' || x === 'publishing').length;
  if (s.every((x) => x === 'cancelled')) return 'cancelled';
  if (active) return s.includes('publishing') || published > 0 || failed > 0 ? 'publishing' : 'scheduled';
  if (published && !failed) return 'published';
  if (published && failed) return 'partially_published';
  if (failed) return 'failed';
  return 'cancelled';
}

/** A content edit invalidates approval; a pure re-time of a scheduled post does not. */
export function editImpact(changedKeys: string[]): 'none' | 'schedule_only' | 'content' {
  const schedule = new Set(['scheduledAt', 'timezone', 'schedule']);
  const meta = new Set(['title', 'campaignId', 'ownerId']);
  const keys = changedKeys.filter((k) => !meta.has(k));
  if (!keys.length) return 'none';
  return keys.every((k) => schedule.has(k)) ? 'schedule_only' : 'content';
}

// ── Per-channel rules ───────────────────────────────────────────────────────
export interface MediaLike {
  id: string;
  kind: 'image' | 'video';
  mimeType: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  durationSec?: number | null;
  status?: string;
}

interface ProviderPostRules {
  captionMax: number;
  hashtagMax?: number;
  requiresMedia: boolean;
  maxImages: number;
  maxVideos: number;
  imageMimes: string[];
  videoMimes: string[];
  maxImageBytes: number;
  maxVideoBytes: number;
  maxVideoSeconds?: number;
  /** Aspect ratio (w/h) the platform accepts for single images, inclusive. */
  imageAspect?: [number, number];
  /** Can images and videos be combined in one post? */
  mixedMedia: boolean;
  note?: string;
}

/**
 * Limits as documented by each platform at the time of writing. They change —
 * treat them as the first line of defence (fail fast with a clear message), not
 * as the source of truth: the provider's own rejection is still mapped to a safe
 * error by retryRules.ts.
 */
export const PROVIDER_POST_RULES: Partial<Record<Provider, ProviderPostRules>> = {
  facebook: {
    captionMax: 63_206, requiresMedia: false, maxImages: 10, maxVideos: 1, mixedMedia: false,
    imageMimes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'], videoMimes: ['video/mp4', 'video/quicktime'],
    maxImageBytes: 10 * 1024 * 1024, maxVideoBytes: 1024 * 1024 * 1024,
  },
  instagram: {
    captionMax: 2_200, hashtagMax: 30, requiresMedia: true, maxImages: 10, maxVideos: 10, mixedMedia: true,
    imageMimes: ['image/jpeg'], videoMimes: ['video/mp4', 'video/quicktime'],
    maxImageBytes: 8 * 1024 * 1024, maxVideoBytes: 300 * 1024 * 1024, maxVideoSeconds: 15 * 60,
    imageAspect: [0.8, 1.91],
    note: 'Instagram accepts JPEG images only through the API.',
  },
  linkedin: {
    captionMax: 3_000, requiresMedia: false, maxImages: 9, maxVideos: 0, mixedMedia: false,
    imageMimes: ['image/jpeg', 'image/png', 'image/gif'], videoMimes: [],
    maxImageBytes: 8 * 1024 * 1024, maxVideoBytes: 0,
  },
  x: {
    captionMax: 280, requiresMedia: false, maxImages: 4, maxVideos: 0, mixedMedia: false,
    imageMimes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'], videoMimes: [],
    maxImageBytes: 5 * 1024 * 1024, maxVideoBytes: 0,
  },
  youtube: {
    captionMax: 5_000, requiresMedia: true, maxImages: 0, maxVideos: 1, mixedMedia: false,
    imageMimes: [], videoMimes: ['video/mp4', 'video/quicktime'], maxImageBytes: 0, maxVideoBytes: 500 * 1024 * 1024,
    note: 'The first line of the caption becomes the video title (100 characters). Videos upload as private unless you choose otherwise.',
  },
  tiktok: {
    captionMax: 2_200, requiresMedia: true, maxImages: 0, maxVideos: 1, mixedMedia: false,
    imageMimes: [], videoMimes: ['video/mp4', 'video/quicktime'], maxImageBytes: 0, maxVideoBytes: 64 * 1024 * 1024, maxVideoSeconds: 10 * 60,
    note: 'Until your TikTok app passes TikTok\'s audit, every post is private (visible only to you). Videos over 64 MB are not supported yet.',
  },
  sandbox: {
    captionMax: 10_000, requiresMedia: false, maxImages: 10, maxVideos: 10, mixedMedia: true,
    imageMimes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'], videoMimes: ['video/mp4', 'video/quicktime'],
    maxImageBytes: 50 * 1024 * 1024, maxVideoBytes: 500 * 1024 * 1024,
  },
};

export interface ValidationIssue {
  targetIndex: number | null;
  field: string;
  code: string;
  message: string;
  severity: 'error' | 'warning';
}

export interface TargetInput {
  provider: Provider;
  caption: string;
  hashtags: string[];
  media: MediaLike[];
  /** Capabilities the connection can really exercise right now. */
  capabilities: ProviderCapability[];
  connectionStatus: string;
  connectionName?: string;
}

/** X counts every URL as 23 characters regardless of its real length. */
export function weightedLength(provider: Provider, text: string): number {
  if (provider !== 'x') return [...text].length;
  const URL_RE = /https?:\/\/\S+/g;
  let len = [...text.replace(URL_RE, '')].length;
  len += (text.match(URL_RE) || []).length * 23;
  return len;
}

/** Caption + hashtags exactly as they will be published. */
export function composeCaption(caption: string, hashtags: string[]): string {
  const tags = hashtags.map((h) => (h.startsWith('#') ? h : `#${h}`)).filter((h) => h.length > 1);
  if (!tags.length) return caption.trim();
  return `${caption.trim()}\n\n${tags.join(' ')}`.trim();
}

export function requiredCapability(contentType: ContentType, media: MediaLike[]): ProviderCapability {
  if (contentType === 'video' || contentType === 'reel' || (media.length === 1 && media[0].kind === 'video')) return 'publish_video';
  if (contentType === 'carousel' || media.length > 1) return 'publish_carousel';
  if (media.length === 1) return 'publish_image';
  return 'publish_text';
}

export function validateTarget(contentType: ContentType, t: TargetInput, index: number): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const err = (field: string, code: string, message: string) => issues.push({ targetIndex: index, field, code, message, severity: 'error' });
  const warn = (field: string, code: string, message: string) => issues.push({ targetIndex: index, field, code, message, severity: 'warning' });
  const label = t.connectionName || t.provider;

  if (t.connectionStatus !== 'connected') {
    err('connection', t.connectionStatus === 'needs_reauth' ? 'CONNECTION_REAUTH_REQUIRED' : 'PROVIDER_UNAVAILABLE',
      `${label} is ${t.connectionStatus.replace('_', ' ')}. Reconnect it from Integrations before publishing.`);
    return issues;
  }
  const rules = PROVIDER_POST_RULES[t.provider];
  if (!rules) {
    err('provider', 'UNSUPPORTED_CAPABILITY', `${label} cannot publish posts through Cubigent yet.`);
    return issues;
  }

  const images = t.media.filter((m) => m.kind === 'image');
  const videos = t.media.filter((m) => m.kind === 'video');
  const need = requiredCapability(contentType, t.media);
  if (!t.capabilities.includes(need)) {
    err('capability', 'UNSUPPORTED_CAPABILITY', `${label} is not able to publish this kind of post (${need.replace('publish_', '')}) with the permissions it was connected with.`);
  }

  const text = composeCaption(t.caption, t.hashtags);
  if (!text && !t.media.length) err('caption', 'VALIDATION_ERROR', `${label}: add a caption or media.`);
  const len = weightedLength(t.provider, text);
  if (len > rules.captionMax) err('caption', 'VALIDATION_ERROR', `${label}: caption is ${len} characters; the limit is ${rules.captionMax}.`);
  if (rules.hashtagMax && t.hashtags.length > rules.hashtagMax) err('hashtags', 'VALIDATION_ERROR', `${label}: at most ${rules.hashtagMax} hashtags.`);

  if (rules.requiresMedia && !t.media.length) err('media', 'MEDIA_VALIDATION_FAILED', `${label} posts need at least one image or video.`);
  if (images.length > rules.maxImages) err('media', 'MEDIA_VALIDATION_FAILED', `${label}: at most ${rules.maxImages} images.`);
  if (videos.length > rules.maxVideos) err('media', 'MEDIA_VALIDATION_FAILED', rules.maxVideos === 0 ? `${label} cannot publish video through Cubigent.` : `${label}: at most ${rules.maxVideos} video(s).`);
  if (!rules.mixedMedia && images.length && videos.length) err('media', 'MEDIA_VALIDATION_FAILED', `${label} does not allow images and videos in the same post.`);
  if (t.media.length > LIMITS.MAX_MEDIA_PER_TARGET) err('media', 'MEDIA_VALIDATION_FAILED', `At most ${LIMITS.MAX_MEDIA_PER_TARGET} media files per channel.`);

  for (const m of t.media) {
    if (m.status && m.status !== 'ready') err('media', 'MEDIA_VALIDATION_FAILED', `A selected file is not ready (${m.status}). Re-upload it.`);
    if (m.kind === 'image') {
      if (!rules.imageMimes.includes(m.mimeType)) err('media', 'MEDIA_VALIDATION_FAILED', `${label}: ${m.mimeType} images are not accepted. ${rules.note ?? `Use ${rules.imageMimes.map((x) => x.replace('image/', '').toUpperCase()).join(', ')}.`}`);
      if (m.sizeBytes > rules.maxImageBytes) err('media', 'MEDIA_VALIDATION_FAILED', `${label}: an image is over ${Math.round(rules.maxImageBytes / 1048576)} MB.`);
      if (rules.imageAspect && m.width && m.height && contentType !== 'carousel') {
        const ratio = m.width / m.height;
        if (ratio < rules.imageAspect[0] - 0.001 || ratio > rules.imageAspect[1] + 0.001) warn('media', 'MEDIA_ASPECT', `${label}: this image's shape (${m.width}×${m.height}) is outside what the platform accepts and may be rejected.`);
      }
    } else {
      if (!rules.videoMimes.includes(m.mimeType)) err('media', 'MEDIA_VALIDATION_FAILED', `${label}: ${m.mimeType} video is not accepted.`);
      if (m.sizeBytes > rules.maxVideoBytes) err('media', 'MEDIA_VALIDATION_FAILED', `${label}: a video is over ${Math.round(rules.maxVideoBytes / 1048576)} MB.`);
      if (rules.maxVideoSeconds && m.durationSec && m.durationSec > rules.maxVideoSeconds) err('media', 'MEDIA_VALIDATION_FAILED', `${label}: a video is longer than ${Math.round(rules.maxVideoSeconds / 60)} minutes.`);
    }
  }
  if (t.provider === 'instagram' && images.length && !t.media.some((m) => m)) warn('altText', 'ALT_TEXT', 'Add alt text so the post is accessible.');
  return issues;
}

export const hasErrors = (issues: ValidationIssue[]): boolean => issues.some((i) => i.severity === 'error');

// ── Scheduling ──────────────────────────────────────────────────────────────
export function assertTimezone(tz: string): string {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; }
  catch { throw new MarketingError('VALIDATION_ERROR', `"${tz}" is not a valid time zone.`, { field: 'timezone' }); }
}

export interface ScheduleInput {
  /** An absolute instant (ISO with offset or Z), OR… */
  scheduledAt?: string | Date | null;
  /** …a wall-clock time in `timezone` (what a date/time picker produces). */
  local?: { date: string; time: string } | null;
  timezone: string;
}

/**
 * Turn what the user picked into the UTC instant we store.
 *  - A wall-clock time that does not exist (spring-forward gap) is REJECTED, not silently shifted.
 *  - One that exists twice (fall-back) resolves to the first occurrence.
 */
export function resolveSchedule(input: ScheduleInput, now: Date = new Date()): { scheduledAt: Date; timezone: string } {
  const timezone = assertTimezone(input.timezone);
  let when: Date;
  if (input.local) {
    const { date, time } = input.local;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
      throw new MarketingError('VALIDATION_ERROR', 'Choose a valid date and time.', { field: 'scheduledAt' });
    }
    when = fromZonedTime(`${date}T${time}:00`, timezone);
    // A wall-clock time that happens twice (clocks go back) must resolve to the FIRST occurrence, as documented.
    // fromZonedTime picks the later one, so step back by the clock change (1h, or 30 min in Lord Howe) while the local time still matches.
    if (!Number.isNaN(when.getTime())) {
      for (const stepMs of [3_600_000, 1_800_000]) {
        const earlier = new Date(when.getTime() - stepMs);
        if (formatInTimeZone(earlier, timezone, "yyyy-MM-dd'T'HH:mm") === `${date}T${time}`) { when = earlier; break; }
      }
    }
    if (Number.isNaN(when.getTime()) || formatInTimeZone(when, timezone, "yyyy-MM-dd'T'HH:mm") !== `${date}T${time}`) {
      throw new MarketingError('VALIDATION_ERROR', `${date} ${time} does not exist in ${timezone} (clocks change that day). Pick a different time.`, { field: 'scheduledAt' });
    }
  } else if (input.scheduledAt) {
    when = new Date(input.scheduledAt);
    if (Number.isNaN(when.getTime())) throw new MarketingError('VALIDATION_ERROR', 'Choose a valid date and time.', { field: 'scheduledAt' });
  } else {
    throw new MarketingError('VALIDATION_ERROR', 'Choose when to publish.', { field: 'scheduledAt' });
  }
  if (when.getTime() < now.getTime() + LIMITS.MIN_SCHEDULE_LEAD_MS) {
    throw new MarketingError('VALIDATION_ERROR', 'Pick a time at least a minute from now.', { field: 'scheduledAt' });
  }
  if (when.getTime() > now.getTime() + LIMITS.MAX_SCHEDULE_HORIZON_DAYS * 86_400_000) {
    throw new MarketingError('VALIDATION_ERROR', `Posts can be scheduled at most ${LIMITS.MAX_SCHEDULE_HORIZON_DAYS} days ahead.`, { field: 'scheduledAt' });
  }
  return { scheduledAt: when, timezone };
}

/** Deterministic key for one intended external publish. A re-schedule changes `runAt`, so it gets a NEW key. */
export function publishIdempotencyKey(postId: string, targetId: string, runAt: Date, generation = 0): string {
  return `pub:${postId}:${targetId}:${runAt.toISOString()}:${generation}`;
}
