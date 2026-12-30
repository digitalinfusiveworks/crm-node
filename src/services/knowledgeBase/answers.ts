import { load } from 'cheerio';
import sanitizeHtml from 'sanitize-html';
import { escapeHtml } from '../blogSeo';
import { KbError, plain } from './content';
import { db, objectId, pageInput, Visibility } from './store';

const aliases: Record<string, string[]> = {
  create: ['set', 'define', 'defining', 'configure', 'configuring', 'apply', 'applying', 'submit', 'submitting', 'raise', 'raising', 'create', 'creates', 'created', 'creating', 'creation', 'schedule', 'schedules', 'scheduled', 'scheduling', 'book', 'booking', 'add', 'adding', 'invite', 'inviting', 'banao', 'banaye', 'banayen', 'banana', 'bnana', 'बनाएं', 'बनाना', 'शेड्यूल'],
  reschedule: ['reschedule', 'rescheduled', 'rescheduling', 'postpone', 'postponed', 'move'],
  cancel: ['cancel', 'cancelled', 'canceled', 'cancellation', 'cancelling', 'रद्द'],
  connect: ['connect', 'connected', 'connecting', 'connection', 'integrate', 'integration', 'reconnect', 'जोड़ें'],
  join: ['join', 'joining', 'attend', 'attending'],
  edit: ['edit', 'editing', 'update', 'updating', 'change', 'changing', 'modify', 'badalna', 'badle'],
  complete: ['complete', 'completed', 'completion', 'finish', 'finished'],
  delete: ['delete', 'deleted', 'deleting', 'remove', 'removing', 'hatana', 'हटाएं'],
  find: ['find', 'locate', 'search', 'searching', 'dhundu', 'dhundhe', 'खोजें'],
  troubleshoot: ['troubleshoot', 'troubleshooting', 'problem', 'problems', 'error', 'errors', 'failed', 'failure', 'missing', 'disconnected', 'unavailable', 'broken', 'blocked', 'nahi', 'nahin', 'नहीं'],
  reset: ['reset', 'resetting', 'forgot', 'forgotten'],
  upload: ['upload', 'uploading', 'uploaded'],
  download: ['download', 'downloading'],
  export: ['export', 'exporting'],
  approve: ['approve', 'approval', 'approving'],
  publish: ['publish', 'publishing', 'published'],
  unpublish: ['unpublish', 'unpublishing'],
  restore: ['restore', 'restoring'],
  assign: ['assign', 'assigning', 'assignment'],
  overview: ['about', 'introduction', 'overview'],
  followup: ['followup'],
  noshow: ['noshow'],
  meeting: ['meeting', 'meetings', 'call', 'calls', 'मीटिंग', 'बैठक'],
  participant: ['participant', 'participants', 'attendee', 'attendees', 'invitee', 'invitees', 'colleague', 'colleagues'],
  client: ['client', 'clients', 'customer', 'customers'],
  calendar: ['calendar', 'calendars', 'कैलेंडर'],
  note: ['note', 'notes'],
  time: ['time', 'timing', 'समय'],
  permission: ['permission', 'permissions', 'access'],
  // --- vocabulary shared by every module (English). Words in one group mean the same thing to a visitor. ---
  enable: ['enable', 'enabled', 'enabling', 'activate', 'activating', 'activation', 'switchon'],
  disable: ['disable', 'disabled', 'disabling', 'deactivate', 'deactivating', 'turnoff', 'switchoff', 'pause', 'pausing'],
  import: ['import', 'importing', 'imported'],
  convert: ['convert', 'converting', 'conversion', 'converted'],
  merge: ['merge', 'merging', 'merged', 'combine', 'combining'],
  share: ['share', 'sharing', 'shared'],
  view: ['view', 'viewing', 'see', 'seeing', 'show', 'display', 'check', 'checking'],
  archive: ['archive', 'archiving', 'archived'],
  target: ['target', 'targets', 'goal', 'goals', 'quota', 'quotas', 'objective', 'objectives', 'okr', 'okrs'],
  lead: ['lead', 'leads', 'enquiry', 'enquiries', 'inquiry', 'inquiries', 'prospect', 'prospects'],
  deal: ['deal', 'deals', 'opportunity', 'opportunities'],
  invoice: ['invoice', 'invoices', 'bill', 'bills'],
  quotation: ['quotation', 'quotations', 'quote', 'quotes', 'estimate', 'estimates'],
  expense: ['expense', 'expenses', 'reimbursement', 'reimbursements', 'claim', 'claims'],
  leave: ['leave', 'leaves', 'timeoff', 'vacation', 'vacations'],
  salary: ['salary', 'salaries', 'wage', 'wages', 'compensation', 'ctc'],
  payslip: ['payslip', 'payslips', 'salaryslip', 'paystub', 'paystubs'],
  attendance: ['attendance', 'checkin', 'checkout', 'punch', 'punchin', 'punchout', 'clockin', 'clockout'],
  employee: ['employee', 'employees', 'staff', 'teammate', 'teammates', 'worker', 'workers'],
  member: ['member', 'members', 'user', 'users', 'person', 'people', 'someone'],
  task: ['task', 'tasks', 'todo', 'todos'],
  ticket: ['ticket', 'tickets'],
  password: ['password', 'passwords', 'passcode', 'credential', 'credentials'],
  notification: ['notification', 'notifications', 'alert', 'alerts', 'reminder', 'reminders'],
  email: ['email', 'emails', 'mail', 'mails'],
  role: ['role', 'roles'],
  form: ['form', 'forms'],
  workspace: ['workspace', 'workspaces', 'organization', 'organisation', 'company', 'account'],
  subscription: ['subscription', 'subscriptions', 'plan', 'plans', 'pricing', 'upgrade', 'downgrade'],
  coupon: ['coupon', 'coupons', 'promo', 'promocode', 'discount', 'discounts', 'voucher'],
  refund: ['refund', 'refunds', 'refunded', 'moneyback'],
  document: ['document', 'documents', 'contract', 'contracts', 'agreement', 'agreements'],
  sign: ['sign', 'signing', 'signature', 'signatures', 'esign', 'esignature'],
  hire: ['hire', 'hiring', 'recruit', 'recruiting', 'recruitment', 'candidate', 'candidates', 'applicant', 'applicants'],
  appraisal: ['appraisal', 'appraisals', 'review', 'reviews', 'rating', 'ratings'],
};
const actionNames = new Set(['create', 'reschedule', 'cancel', 'connect', 'join', 'edit', 'complete', 'delete',
  'find', 'troubleshoot', 'reset', 'upload', 'download', 'export', 'approve', 'publish', 'unpublish', 'restore', 'assign', 'overview', 'followup', 'noshow',
  'enable', 'disable', 'import', 'convert', 'merge', 'share', 'view', 'archive']);
const lookup = new Map(Object.entries(aliases).flatMap(([key, words]) => words.map(word => [word, key] as const)));
const stop = new Set(('how can could would should i we you a an the to do does did my your our is are was were in on for by of with from what where when why which who please tell me help step steps guide guides ' +
  'want need get using use able possible there this that it be if so into at as or new another particular specific ' +
  'kaise kese kaisey karu kare karen kro karo karna hai hain mujhe mera meri apna apni ko ka ki ke se mai mein ek aur ' +
  'aa raha rha rahi rhi rahe sakta sakte hu ho hogi होगा कैसे करें करना है मुझे').split(/\s+/));

function words(text: string): string[] {
  const rewritten = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\bcheck[\s-]+(in|out)\b/g, 'check$1')
    .replace(/\bno[\s-]+show\b/g, 'noshow').replace(/\bfollow[\s-]+up\b/g, 'followup')
    .replace(/\bnot\s+(working|available|showing|appearing|connected)\b/g, 'troubleshoot');
  return rewritten.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}
function token(word: string): string {
  if (lookup.has(word)) return lookup.get(word)!;
  if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
  if (word.length > 4 && word.endsWith('s') && !/(ss|us|is)$/.test(word)) return word.slice(0, -1);
  return word;
}
function tokens(text: string) {
  return new Set(words(text).filter(word => !stop.has(word)).map(token));
}

interface Question {
  tokens: Set<string>; topics: string[]; actions: string[]; search: string;
}
export function parseQuestion(text: string): Question {
  const meaningful = tokens(text);
  if (/\bwhat\s+(is|are)\b/i.test(text)) meaningful.add('overview');
  if (meaningful.has('edit') && meaningful.has('meeting') && meaningful.has('time')) {
    meaningful.delete('edit'); meaningful.add('reschedule');
  }
  if (meaningful.has('troubleshoot')) {
    meaningful.delete('find');
    meaningful.delete('connect');
  }
  const actions = [...meaningful].filter(word => actionNames.has(word));
  const topics = [...meaningful].filter(word => !actionNames.has(word));
  const expanded = new Set(words(text).filter(word => !stop.has(word)));
  for (const word of meaningful) {
    expanded.add(word); expanded.add(word + 's');
    for (const synonym of aliases[word] ?? []) expanded.add(synonym);
  }
  return { tokens: meaningful, topics, actions, search: [...expanded].join(' ') };
}

export interface HelpSection {
  id: string; title: string; parents: string[]; html: string; text: string; level: number; start: number; end: number;
}
export function extractSections(html: string, articleTitle: string): HelpSection[] {
  const $ = load(html, {}, false);
  $('script,style,iframe,object,embed,form,input,button').remove();
  // Editors often put pasted headings in div wrappers.
  $('div').get().reverse().forEach(element => $(element).replaceWith($(element).contents()));
  const blocks = $.root().contents().toArray().filter(element => element.type !== 'text' || Boolean(element.data.trim()));
  const headings: { index: number; level: number; id: string; title: string; parents: string[] }[] = [];
  const stack: { level: number; title: string }[] = [];
  blocks.forEach((element, index) => {
    if (element.type !== 'tag' || !/^h[2-4]$/.test(element.name)) return;
    const level = Number(element.name[1]);
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    const proposed = $(element).attr('id') || '';
    const id = /^kb-heading-\d+$/.test(proposed) ? proposed : `kb-heading-${headings.length + 1}`;
    const title = $(element).text().trim();
    headings.push({ index, level, id, title, parents: stack.map(parent => parent.title) });
    stack.push({ level, title });
  });
  if (!headings.length) {
    return blocks.flatMap((element, index) => {
      const text = $(element).text().trim();
      if (!text) return [];
      return [{ id: `kb-passage-${index + 1}`, title: articleTitle, parents: [], html: $.html(element), text,
        level: 2, start: index, end: index + 1 }];
    });
  }
  return headings.flatMap((heading, index) => {
    const next = headings.slice(index + 1).find(item => item.level <= heading.level);
    const end = next?.index ?? blocks.length;
    const content = blocks.slice(heading.index + 1, end);
    const text = content.map(element => $(element).text()).join(' ').replace(/\s+/g, ' ').trim();
    if (!text) return [];
    return [{ id: heading.id, title: heading.title, parents: heading.parents,
      html: content.map(element => $.html(element)).join(''), text, level: heading.level, start: heading.index, end }];
  });
}

function headingTokens(section: HelpSection) {
  const heading = tokens(section.id.startsWith('kb-passage-') ? '' : section.title);
  // Short headings inherit a clear meaning inside their parent section.
  if (/^who\??$/i.test(section.title.trim())) { heading.add('create'); heading.add('participant'); }
  if (/^when\??$/i.test(section.title.trim())) { heading.add('time'); heading.add('create'); }
  if (/^where\??$/i.test(section.title.trim())) heading.add('location');
  return heading;
}

const tokenMemo = new WeakMap<HelpSection, { heading: Set<string>; body: Set<string>; parents: Set<string> }>();
function sectionTokens(section: HelpSection) {
  let memo = tokenMemo.get(section);
  if (!memo) {
    memo = { heading: headingTokens(section), body: tokens(section.text), parents: tokens(section.parents.join(' ')) };
    tokenMemo.set(section, memo);
  }
  return memo;
}

export function scoreSection(section: HelpSection, question: Question, context: string) {
  const { heading, body, parents } = sectionTokens(section);
  const contextWords = tokens(context);
  const local = new Set([...heading, ...parents, ...body]);
  if (!question.tokens.size) return null;
  const topicMatches = question.topics.filter(word => local.has(word));
  if (question.topics.length && topicMatches.length / question.topics.length < 0.75) return null;
  const matchedActions = question.actions.filter(action => heading.has(action) || body.has(action));
  if (question.actions.length && !matchedActions.length) return null;
  // Do not let the article's broad title alone supply an answer to a question.
  if (!question.topics.some(word => local.has(word)) && !matchedActions.some(action => heading.has(action))) return null;
  let score = 0;
  for (const word of question.tokens) {
    score += heading.has(word) ? 12 : parents.has(word) ? 4 : body.has(word) ? 2 : contextWords.has(word) ? 1 : 0;
  }
  score += matchedActions.filter(action => heading.has(action)).length * 10;
  if (!question.actions.length && [...heading].some(word => actionNames.has(word) && word !== 'overview')) score += 4;
  score -= question.topics.length - topicMatches.length;
  return { score, matchedActions, direct: matchedActions.some(action => heading.has(action)) };
}

function focusSection(section: HelpSection, question: Question, context: string) {
  const full = scoreSection(section, question, context);
  if (!full) return null;
  if (full.direct || !question.actions.length) return { section, ...full };
  const $ = load(section.html, {}, false);
  const passages = $.root().contents().toArray().flatMap(element => {
    if (element.type !== 'tag' || /^h[2-4]$/.test(element.name)) return [];
    const previous = $(element).prev();
    const prerequisite = previous.is('p') && previous.text().length < 500
      && /\b(before|after|only|must|require|authorized|permission)\b/i.test(previous.text()) ? $.html(previous) : '';
    const passage = { ...section, html: prerequisite + $.html(element), text: $(element).text() };
    const score = scoreSection(passage, question, context);
    return score ? [{ section: passage, ...score }] : [];
  });
  return passages.sort((a, b) => b.score - a.score)[0] ?? null;
}

function answerHtml(html: string) {
  const $ = load(html, {}, false);
  $('img').remove();
  $('[id]').removeAttr('id');
  let truncated = false;
  let textSize = 0;
  const selected: string[] = [];
  for (const element of $.root().contents().toArray()) {
    const text = $(element).text();
    if (textSize + text.length > 6000) {
      if (!selected.length) selected.push(`<p>${escapeHtml(text.slice(0, 6000))}</p>`);
      truncated = true;
      break;
    }
    selected.push($.html(element));
    textSize += text.length;
  }
  const clean = sanitizeHtml(selected.join(''), {
    allowedTags: ['p', 'br', 'h2', 'h3', 'h4', 'strong', 'b', 'em', 'i', 'u', 'ul', 'ol', 'li', 'a', 'table',
      'thead', 'tbody', 'tr', 'th', 'td', 'pre', 'code', 'figure', 'figcaption', 'blockquote', 'hr'],
    allowedAttributes: { a: ['href'] }, allowedSchemes: ['https', 'http', 'mailto'], allowProtocolRelative: false,
  });
  return { html: clean, truncated };
}

// ---------------------------------------------------------------------------------------------
// Question answering over "guides" (one long article per product area, split into sections by heading).
// The matching core below is pure (no database), so it can be unit-tested; `questionAnswers` feeds it.
// ---------------------------------------------------------------------------------------------

export interface Guide {
  articleId: string; revisionId: string; articleTitle: string; path: string; updatedAt: Date;
  context: string; sections: HelpSection[];
}
interface Candidate {
  articleId: string; revisionId: string; articleTitle: string; path: string; updatedAt: Date;
  section: HelpSection; score: number; direct: boolean; matchedActions: string[];
}
/** A choice shown to the visitor: a section of a guide, or (when nothing matches) a whole guide. */
export interface Suggestion {
  kind: 'section' | 'guide'; articleId: string; sectionId: string; title: string; articleTitle: string; path: string;
}
function result(candidate: Candidate) {
  const { section } = candidate;
  return { articleId: candidate.articleId, sectionId: section.id, articleTitle: candidate.articleTitle,
    title: section.title, path: candidate.path, anchor: section.id.startsWith('kb-heading-') ? section.id : '',
    breadcrumbs: section.parents, updatedAt: candidate.updatedAt, ...answerHtml(section.html) };
}
function suggestion(item: Candidate): Suggestion {
  return { kind: 'section', articleId: item.articleId, sectionId: item.section.id, title: item.section.title,
    articleTitle: item.articleTitle, path: item.path };
}

// --- spelling: a word that exists nowhere in the guides is replaced by a close word that does ---
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const rows: number[][] = [];
  for (let i = 0; i <= a.length; i++) { rows.push(new Array(b.length + 1).fill(0)); rows[i][0] = i; }
  for (let j = 0; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let best = max + 1;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
      best = Math.min(best, rows[i][j]);
    }
    if (best > max) return max + 1;
  }
  return rows[a.length][b.length];
}
// Every real word used in a guide (with how often), so a misspelling can be matched to a word readers will see.
const vocabularies = new WeakMap<HelpSection[], Map<string, number>>();
function vocabularyOf(sections: HelpSection[]): Map<string, number> {
  let vocab = vocabularies.get(sections);
  if (!vocab) {
    vocab = new Map<string, number>();
    for (const section of sections) {
      for (const word of words(`${section.title} ${section.parents.join(' ')} ${section.text}`)) {
        if (word.length >= 4 && /^[a-z]+$/.test(word)) vocab.set(word, (vocab.get(word) ?? 0) + 1);
      }
    }
    vocabularies.set(sections, vocab);
  }
  return vocab;
}
function correctQuestion(text: string, guides: Guide[]): string {
  const vocab = new Map<string, number>();
  for (const guide of guides) for (const [word, count] of vocabularyOf(guide.sections)) vocab.set(word, (vocab.get(word) ?? 0) + count);
  let changed = false;
  const corrected = words(text).map(word => {
    if (stop.has(word) || word.length < 4 || !/^[a-z]+$/.test(word) || lookup.has(word)) return word;
    if (vocab.has(word) || vocab.has(token(word)) || vocab.has(word + 's')) return word;
    const limit = word.length >= 9 ? 2 : 1;
    let best = '';
    let bestDistance = limit + 1;
    let bestCount = 0;
    for (const [candidate, count] of vocab) {
      if (candidate[0] !== word[0] || Math.abs(candidate.length - word.length) > limit) continue;
      const d = distance(word, candidate, limit);
      if (d > limit) continue;
      if (d < bestDistance || d === bestDistance && count > bestCount) { best = candidate; bestDistance = d; bestCount = count; }
    }
    if (!best) return word;
    changed = true;
    return best;
  });
  return changed ? corrected.join(' ') : text;
}

type Selection = { article?: string; section?: string };
function collect(guides: Guide[], question: Question, selection: Selection): Candidate[] {
  const matches: Candidate[] = [];
  if (!question.tokens.size && !selection.article) return matches;
  for (const guide of guides) {
    if (selection.article && guide.articleId !== selection.article) continue;
    for (const section of guide.sections) {
      if (selection.section && section.id !== selection.section) continue;
      const scored = selection.article ? { section, score: 100, direct: true, matchedActions: question.actions }
        : focusSection(section, question, guide.context);
      if (!scored) continue;
      matches.push({ ...scored, articleId: guide.articleId, revisionId: guide.revisionId, articleTitle: guide.articleTitle,
        path: guide.path, updatedAt: guide.updatedAt });
    }
  }
  return matches;
}

function rank(matches: Candidate[]): Candidate[] {
  const ranked = [...matches].sort((a, b) => b.score - a.score || a.section.level - b.section.level
    || a.articleId.localeCompare(b.articleId) || a.section.start - b.section.start);
  const unique = ranked.filter((item, index, all) => !all.slice(0, index).some(other =>
    other.section.title === item.section.title && other.section.text === item.section.text));
  const chosen: Candidate[] = [];
  for (const item of unique) {
    if (chosen.some(other => other.articleId === item.articleId &&
      (other.section.start <= item.section.start && other.section.end >= item.section.end
        || item.section.start <= other.section.start && item.section.end >= other.section.end))) continue;
    chosen.push(item);
  }
  return chosen;
}

/** Closest headings when nothing matches exactly: any section whose heading shares a topic word. */
function relatedSections(guides: Guide[], question: Question): Suggestion[] {
  const needles = question.topics.length ? question.topics : question.actions;
  if (!needles.length) return [];
  const found: { guide: Guide; section: HelpSection; score: number }[] = [];
  for (const guide of guides) {
    for (const section of guide.sections) {
      if (section.id.startsWith('kb-passage-')) continue;
      const { heading, parents } = sectionTokens(section);
      const hits = needles.filter(word => heading.has(word) || parents.has(word)).length;
      if (hits) found.push({ guide, section, score: hits * 10 + (section.level === 2 ? 2 : section.level === 3 ? 1 : 0) });
    }
  }
  return capPerGuide(found.sort((a, b) => b.score - a.score).map(item => ({
    kind: 'section' as const, articleId: item.guide.articleId, sectionId: item.section.id, title: item.section.title,
    articleTitle: item.guide.articleTitle, path: item.guide.path })), 3, 6);
}
function capPerGuide<T extends { articleId: string }>(items: T[], perGuide: number, total: number): T[] {
  const used = new Map<string, number>();
  const out: T[] = [];
  for (const item of items) {
    const count = used.get(item.articleId) ?? 0;
    if (count >= perGuide) continue;
    used.set(item.articleId, count + 1);
    out.push(item);
    if (out.length >= total) break;
  }
  return out;
}

export interface Outcome {
  state: 'answered' | 'clarify' | 'empty'; total: number; answers: ReturnType<typeof result>[];
  suggestions: Suggestion[]; message: string; corrected: string;
}
export function answerFrom(guides: Guide[], q: string, selection: Selection = {}, page = { skip: 0, limit: 5 }): Outcome {
  let question = parseQuestion(q);
  let corrected = '';
  let matches = collect(guides, question, selection);
  if (!matches.length && !selection.article) {
    const fixed = correctQuestion(q, guides);
    if (fixed !== q) {
      const retry = parseQuestion(fixed);
      const again = collect(guides, retry, selection);
      if (again.length) { question = retry; matches = again; corrected = fixed; }
    }
  }
  const chosen = rank(matches);
  const hasIntent = question.actions.length > 0 || Boolean(selection.article)
    || /\b(how|kaise|kese)\b/i.test(q) && question.topics.length >= 2;
  const possible = hasIntent ? chosen.filter(item => item.direct || item.score >= (chosen[0]?.score ?? 0) * 0.9) : [];
  let answerCandidates = possible.filter((item, index, all) => !all.slice(0, index).some(other =>
    other.articleId === item.articleId && item.matchedActions.every(action => other.matchedActions.includes(action))));

  // A short question that fits several areas ("how can I set target") asks which one is meant,
  // unless the visitor named exactly one area ("meeting" is the Meetings guide).
  if (answerCandidates.length && !selection.article && question.tokens.size <= 2) {
    const best = answerCandidates[0].score;
    const strong = [...new Set(answerCandidates.filter(item => item.score >= best * 0.7).map(item => item.articleId))];
    if (strong.length >= 2) {
      const named = strong.filter(id => {
        const titleWords = tokens(guides.find(guide => guide.articleId === id)?.articleTitle ?? '');
        return question.topics.length > 0 && question.topics.every(word => titleWords.has(word));
      });
      if (named.length === 1) {
        answerCandidates = answerCandidates.filter(item => item.articleId === named[0]);
      } else {
        const options = capPerGuide(answerCandidates.filter(item => strong.includes(item.articleId)), 3, 8);
        return { state: 'clarify', total: 0, answers: [], corrected, suggestions: options.map(suggestion),
          message: 'Your question fits more than one area. Choose the one you mean.' };
      }
    }
  }
  if (answerCandidates.length) {
    return { state: 'answered', total: answerCandidates.length, corrected, suggestions: [], message: '',
      answers: answerCandidates.slice(page.skip, page.skip + page.limit).map(result) };
  }
  if (chosen.length) {
    return { state: 'clarify', total: 0, answers: [], corrected, message: 'Choose the topic you need help with.',
      suggestions: chosen.slice(0, 8).map(suggestion) };
  }
  if (selection.article) return { state: 'empty', total: 0, answers: [], suggestions: [], corrected, message: '' };
  const near = relatedSections(guides, question);
  if (near.length) {
    return { state: 'clarify', total: 0, answers: [], corrected, suggestions: near,
      message: 'We could not find an exact answer. These topics may help.' };
  }
  return { state: 'empty', total: 0, answers: [], corrected,
    suggestions: guides.slice(0, 20).map(guide => ({ kind: 'guide' as const, articleId: guide.articleId, sectionId: '',
      title: guide.articleTitle, articleTitle: guide.articleTitle, path: guide.path })),
    message: 'No published answer matched this question. Try a specific action and topic.' };
}

/** Suggestions while typing: headings that contain what has been typed so far. */
export function suggestFrom(guides: Guide[], text: string): Suggestion[] {
  const needle = text.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  if (needle.length < 2) return [];
  const question = parseQuestion(needle);
  const last = words(needle).pop() ?? '';
  const scored: { guide: Guide; section: HelpSection; score: number }[] = [];
  for (const guide of guides) {
    for (const section of guide.sections) {
      if (section.id.startsWith('kb-passage-')) continue;
      const { heading, parents } = sectionTokens(section);
      let score = section.title.toLowerCase().includes(needle) ? 50 : 0;
      for (const word of question.tokens) score += heading.has(word) ? 10 : parents.has(word) ? 3 : 0;
      if (last.length >= 2 && [...heading].some(word => word.startsWith(last))) score += 6;
      if (score >= 6) scored.push({ guide, section, score: score + (section.level === 3 ? 1 : 0) });
    }
  }
  return capPerGuide(scored.sort((a, b) => b.score - a.score).map(item => ({
    kind: 'section' as const, articleId: item.guide.articleId, sectionId: item.section.id, title: item.section.title,
    articleTitle: item.guide.articleTitle, path: item.guide.path })), 3, 8);
}

// --- database side -----------------------------------------------------------------------------
const sectionCache = new Map<string, HelpSection[]>();   // revisions never change, so sections can be kept
async function loadGuides(visibility: Visibility[], only: ReturnType<typeof objectId> | null): Promise<Guide[]> {
  const c = db();
  const articles = await c.articles.find({ 'live.visibility': { $in: visibility }, ...(only ? { _id: only } : {}) }, { projection: {
    'live.revisionId': 1, 'live.title': 1, 'live.path': 1, 'live.lastmod': 1, 'live.categoryText': 1, 'live.tagText': 1,
    'live.visibility': 1 } }).sort({ 'live.title': 1 }).limit(200).toArray();
  const guides: Guide[] = [];
  for (const article of articles) {
    const live = article.live;
    if (!live) continue;
    const key = String(live.revisionId);
    let sections = sectionCache.get(key);
    if (!sections) {
      const revision = await c.revisions.findOne({ _id: live.revisionId, articleId: article._id, visibility: live.visibility },
        { projection: { sanitizedHtml: 1 } });
      if (!revision) continue;
      sections = extractSections(revision.sanitizedHtml, live.title);
      sectionCache.set(key, sections);
      if (sectionCache.size > 150) sectionCache.delete(sectionCache.keys().next().value as string);
    }
    guides.push({ articleId: String(article._id), revisionId: key, articleTitle: live.title, path: live.path,
      updatedAt: live.lastmod, context: [live.title, live.categoryText, live.tagText].join(' '), sections });
  }
  return guides;
}

/** Remember questions that found no exact answer, so the team can see what the guides are missing. */
async function recordMiss(q: string, state: string) {
  const query = q.trim().replace(/\s+/g, ' ').toLowerCase();
  if (query.length < 3) return;
  const now = new Date();
  await db().searchMisses.updateOne({ _id: query }, {
    $inc: { count: 1 }, $set: { query, state, lastAt: now }, $setOnInsert: { firstAt: now },
  }, { upsert: true });
}

export async function questionAnswers(visibility: Visibility[], query: Record<string, unknown>) {
  const q = plain(query.q, 160, 'q');
  const pagination = pageInput({ limit: 5, ...query });
  const selectedArticle = query.article ? objectId(query.article, 'article') : null;
  const selectedSection = plain(query.section, 80, 'section');
  if (Boolean(selectedArticle) !== Boolean(selectedSection)) throw new KbError(400, 'Choose both an article and a section.');
  if (selectedSection && !/^kb-(heading|passage)-\d+$/.test(selectedSection)) throw new KbError(400, 'Invalid section.');
  const guides = await loadGuides(visibility, selectedArticle);
  const outcome = answerFrom(guides, q, { article: selectedArticle ? String(selectedArticle) : undefined, section: selectedSection || undefined },
    { skip: pagination.skip, limit: pagination.limit });
  if (selectedArticle && !outcome.answers.length) throw new KbError(404, 'This answer is no longer available. Search again.');
  if (!selectedArticle && outcome.state !== 'answered' && visibility.length === 1 && visibility[0] === 'public') {
    recordMiss(q, outcome.state).catch(error => console.error('[knowledge-base-search-miss]', error));
  }
  return { kind: 'answers', state: outcome.state, query: q, corrected: outcome.corrected, total: outcome.total,
    page: pagination.page, limit: pagination.limit, answers: outcome.answers, suggestions: outcome.suggestions, message: outcome.message };
}

export async function questionSuggestions(visibility: Visibility[], query: Record<string, unknown>) {
  const q = plain(query.q, 160, 'q');
  if (q.length < 2) return { items: [] };
  return { items: suggestFrom(await loadGuides(visibility, null), q) };
}
