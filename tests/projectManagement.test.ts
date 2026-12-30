import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { between, before, after, sequence } from '../src/utils/lexoRank';
import { addDaysToDateKey, weekStartOfDateKey, dateOnlyFromKey, istDateTimeParts } from '../src/utils/istDate';
import { formatDate, formatDateOnly } from '../src/utils/csv';
import { castFilter } from '../src/utils/mongoCast';
import { isOwnerOrAdmin, timeLogReadScope } from '../src/utils/projectVisibility';
import { hasModulePermission } from '../src/middleware/auth';
import { fmtDateTime, parseQuickAdd, wipSprintScope } from '../src/services/projectHelpers';
import { countedValues, scopeTotals, scopeTotalsWhere, SprintScopeError } from '../src/services/sprintScope';
import { calendarWeeks } from '../src/services/taskFilters';
import Task from '../src/models/Task';
import TimeLog from '../src/models/TimeLog';

// Project management — logic that can be checked without a database.

// ── Board ranks ──────────────────────────────────────────────────────────────

test('rank: dropping a card at the very top, again and again, keeps it on top', () => {
  let top = 'n';
  for (let i = 0; i < 2000; i++) {
    const next = between(null, top);
    assert.ok(next < top, `step ${i}: "${next}" should sort before "${top}"`);
    top = next;
  }
  // The old shortcut broke here: before("0") returned "0h", which sorts AFTER "0".
  assert.ok(before('1') < '1');
  assert.ok(before('0n') < '0n');
});

test('rank: random inserts between neighbours always land between them', () => {
  const list = ['n'];
  let seed = 7;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let i = 0; i < 20000; i++) {
    const pos = Math.floor(rand() * (list.length + 1));
    const prev = pos > 0 ? list[pos - 1] : null;
    const next = pos < list.length ? list[pos] : null;
    const r = between(prev, next);
    if (prev !== null) assert.ok(r > prev, `"${r}" > "${prev}"`);
    if (next !== null) assert.ok(r < next, `"${r}" < "${next}"`);
    list.splice(pos, 0, r);
  }
  assert.equal(new Set(list).size, list.length, 'ranks are unique');
});

test('rank: creating tasks at the end keeps ranks short, however many there are', () => {
  // Every new task is ranked after the last one. The old after() halved toward
  // 'z' and then appended a character per task: 1,000 tasks, 1,000-char ranks.
  let last = 'n';
  for (let i = 0; i < 50000; i++) {
    const next = after(last);
    assert.ok(next > last, `"${next}" > "${last}"`);
    assert.ok(!next.endsWith('0'), 'never ends in 0, so there is always room below');
    last = next;
  }
  assert.ok(last.length <= 4, `after 50,000 appends the rank is "${last}"`);
  assert.deepEqual(sequence(3), ['n', 'n001', 'n002']);
  assert.equal(after('n00z'), 'n01');   // the carry is trimmed, not kept as a trailing 0
  assert.equal(after('zzzz'), 'zzzz1'); // only past ~600,000 appends does it grow
});

test('rank: dragging to the very top again and again keeps ranks short too', () => {
  let top = 'n';
  for (let i = 0; i < 50000; i++) {
    const next = between(null, top);
    assert.ok(next < top && !next.endsWith('0'));
    top = next;
  }
  assert.ok(top.length <= 4, `after 50,000 top drops the rank is "${top}"`);
  assert.equal(before('n'), 'mzzz');
  assert.equal(before('n001'), 'mzzz'); // 'n000' would end in 0, so it counts down once more
  assert.ok(before('0001') < '0001');  // all-zero territory falls back to halving
});

test('rank: ranks from the old scheme still work as neighbours', () => {
  for (const legacy of ['n', 'zn', 'znnnnnnn', '0h', 'b', '1', '0zzz']) {
    assert.ok(after(legacy) > legacy, `after ${legacy}`);
    assert.ok(before(legacy) < legacy, `before ${legacy}`);
    const mid = between(legacy, after(legacy));
    assert.ok(mid > legacy && mid < after(legacy), `between ${legacy} and the next`);
  }
});

// ── Dates (IST) ──────────────────────────────────────────────────────────────

test('date keys: calendar arithmetic and Monday-start weeks', () => {
  assert.equal(addDaysToDateKey('2026-09-30', 1), '2026-10-01');
  assert.equal(addDaysToDateKey('2026-03-01', -1), '2026-02-28');
  assert.equal(weekStartOfDateKey('2026-10-02'), '2026-09-28'); // Friday → Monday
  assert.equal(weekStartOfDateKey('2026-09-28'), '2026-09-28'); // Monday stays
  assert.equal(weekStartOfDateKey('2026-10-04'), '2026-09-28'); // Sunday → previous Monday
  assert.equal(dateOnlyFromKey('2026-10-20').toISOString(), '2026-10-20T00:00:00.000Z');
});

test('IST formatting never depends on the server time zone', () => {
  const lateUtc = new Date('2026-10-02T20:00:00.000Z'); // 01:30 on 3 Oct in IST
  assert.deepEqual(istDateTimeParts(lateUtc), { year: '2026', month: '10', day: '03', hour: '01', minute: '30' });
  assert.equal(fmtDateTime(lateUtc), '03 Oct 2026, 01:30');
  assert.equal(formatDate(lateUtc), '2026-10-03 01:30');
  assert.equal(formatDate(lateUtc, 'YYYY-MM-DD'), '2026-10-03');
  // Date-only fields print as the day itself, never with a clock time.
  assert.equal(formatDateOnly(dateOnlyFromKey('2026-10-20'), 'YYYY-MM-DD HH:mm'), '2026-10-20');
  assert.equal(formatDateOnly(null), '');
});

test('quick-add "today" / "tomorrow" use the IST calendar day, stored like a picked date', () => {
  // 01:30 IST on 3 Oct — the old "now + 24h" put "tomorrow" on 3 Oct.
  const now = new Date('2026-10-02T20:00:00.000Z');
  assert.equal(parseQuickAdd('Ship it tomorrow', now).dueDate?.toISOString(), '2026-10-04T00:00:00.000Z');
  assert.equal(parseQuickAdd('Ship it today', now).dueDate?.toISOString(), '2026-10-03T00:00:00.000Z');
  assert.equal(parseQuickAdd('Plan next week', now).dueDate?.toISOString(), '2026-10-10T00:00:00.000Z');
  const p = parseQuickAdd('Fix login @ravi !high #bug tomorrow', now);
  assert.equal(p.title, 'Fix login');
  assert.equal(p.assigneeName, 'ravi');
  assert.equal(p.priority, 'high');
  assert.equal(p.type, 'bug');
});

test('"this week" / "next week" are calendar weeks, Monday 00:00 to Sunday 23:59 IST', () => {
  const friday = new Date('2026-10-02T06:00:00.000Z'); // Fri 2 Oct, 11:30 IST
  const w = calendarWeeks(friday);
  assert.equal(w.thisStart.toISOString(), '2026-09-27T18:30:00.000Z'); // Mon 28 Sep 00:00 IST
  assert.equal(w.thisEnd.toISOString(), '2026-10-04T18:29:59.999Z');   // Sun 4 Oct 23:59:59.999 IST
  assert.equal(w.nextStart.toISOString(), '2026-10-04T18:30:00.000Z'); // Mon 5 Oct 00:00 IST
  assert.equal(w.nextEnd.toISOString(), '2026-10-11T18:29:59.999Z');
  // A task due Monday next week (stored UTC midnight) is NOT "this week".
  const nextMonday = dateOnlyFromKey('2026-10-05').getTime();
  assert.ok(nextMonday > w.thisEnd.getTime() && nextMonday >= w.nextStart.getTime());
});

// ── Sprint counting rule ─────────────────────────────────────────────────────

const t = (id: string, o: Record<string, any> = {}) => ({ _id: id, parentTaskId: null, type: 'task', ...o });

test('counting: a parent\'s own estimate covers its subtasks — no double counting', () => {
  const tasks = [
    t('story', { estimateHours: 8, storyPoints: 5 }),
    t('s1', { type: 'subtask', parentTaskId: 'story', estimateHours: 3 }),
    t('s2', { type: 'subtask', parentTaskId: 'story', estimateHours: 4, storyPoints: 1 }),
  ];
  assert.deepEqual(scopeTotals(tasks), { points: 5, hours: 8, count: 1 });
});

test('counting: without a parent estimate, each subtask counts for itself', () => {
  const tasks = [
    t('task'),
    t('s1', { type: 'subtask', parentTaskId: 'task', estimateHours: 2, assigneeId: 'a' }),
    t('s2', { type: 'subtask', parentTaskId: 'task', estimateHours: 3, assigneeId: 'b' }),
  ];
  const hrs = countedValues(tasks, 'estimateHours');
  assert.equal(hrs.get('s1'), 2);
  assert.equal(hrs.get('s2'), 3);
  assert.equal(scopeTotals(tasks).hours, 5);
});

test('counting: an epic\'s value covers grandchildren too, and done-only totals use the whole set', () => {
  const tasks = [
    t('epic', { type: 'epic', storyPoints: 20 }),
    t('story', { type: 'story', parentTaskId: 'epic' }),
    t('sub', { type: 'subtask', parentTaskId: 'story', storyPoints: 2, statusCategory: 'done' }),
    t('other', { storyPoints: 3, statusCategory: 'done' }),
  ];
  assert.equal(scopeTotals(tasks).points, 23);
  // The done subtask is still covered by its epic, so only "other" counts.
  assert.equal(scopeTotalsWhere(tasks, (x) => x.statusCategory === 'done').points, 3);
  assert.equal(scopeTotals(tasks).count, 3); // epic, story, other — subtasks aren't items
});

test('sprint scope errors carry an HTTP status', () => {
  assert.equal(new SprintScopeError('completed').status, 422);
  assert.equal(new SprintScopeError('missing', 404).status, 404);
});

// ── Query helpers ────────────────────────────────────────────────────────────

test('castFilter turns request strings into ObjectIds for aggregate(), nested too', () => {
  const ws = '66f1aaaaaaaaaaaaaaaaaaaa';
  const m = '66f1cccccccccccccccccccc';
  const c: any = castFilter(Task, {
    workspaceId: ws, sprintId: null, title: /x/i,
    $and: [{ $or: [{ assigneeId: { $in: [m] } }, { assigneeId: null }] }],
  });
  assert.ok(c.workspaceId instanceof mongoose.Types.ObjectId);
  assert.ok(c.$and[0].$or[0].assigneeId.$in[0] instanceof mongoose.Types.ObjectId);
  assert.equal(c.sprintId, null);
  assert.ok(c.title instanceof RegExp);
  const tl: any = castFilter(TimeLog, { memberId: { $in: [m] }, dateKey: { $gte: '2026-09-01' } });
  assert.ok(tl.memberId.$in[0] instanceof mongoose.Types.ObjectId);
  assert.equal(tl.dateKey.$gte, '2026-09-01');
  assert.throws(() => castFilter(Task, { workspaceId: 'not-an-id' }), { name: 'CastError' });
});

test('the workspace owner reads every time entry and holds every module permission', async () => {
  const owner: any = { accountType: 'owner', userId: '66f1aaaaaaaaaaaaaaaaaaaa' };
  assert.equal(await isOwnerOrAdmin(owner), true);
  assert.equal(await timeLogReadScope(owner), null);
  assert.equal(await hasModulePermission(owner, 'leads', 'read'), true);
});

test('WIP limits are judged within the sprint only on projects that run sprints', () => {
  assert.equal(wipSprintScope({ settings: { enableSprints: true } }, 's1'), 's1');
  assert.equal(wipSprintScope({ settings: { enableSprints: true } }, null), null);   // backlog
  assert.equal(wipSprintScope({ settings: { enableSprints: false } }, 's1'), undefined); // Kanban: all
});