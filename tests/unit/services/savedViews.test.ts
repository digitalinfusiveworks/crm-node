/**
 * Saved task views (services/savedViews): scope / project rules, names,
 * filter sanitising (unknown keys dropped, bad values 400), sort, grouping,
 * columns, booleans, order, edit rights and dropdown ordering.
 */
import * as V from '../../../src/services/savedViews';
import { VIEW_COLUMNS } from '../../../src/models/SavedView';

const ID = '65f0a0a0a0a0a0a0a0a0a0a0';
const bad = (fn: () => unknown, msg: RegExp) => { expect(fn).toThrow(V.ViewError); expect(fn).toThrow(msg); };

describe('services/savedViews', () => {
  it('TC-UNIT-VIEWS-001 scope and project rules', () => {
    expect(V.parseScope('list')).toBe('list');
    bad(() => V.parseScope(''), /scope is required/);
    bad(() => V.parseScope('kanban'), /Invalid scope/);
    expect(V.parseViewProjectId(undefined, 'my_tasks')).toBeNull();
    bad(() => V.parseViewProjectId(ID, 'my_tasks'), /cross-project/);
    bad(() => V.parseViewProjectId('', 'board'), /projectId is required/);
    bad(() => V.parseViewProjectId('nope', 'board'), /valid id/);
    expect(V.parseViewProjectId(ID, 'board')).toBe(ID);
    expect(V.isProjectScope('gantt')).toBe(true);
  });

  it('TC-UNIT-VIEWS-002 names are trimmed, collapsed and length-checked', () => {
    expect(V.normalizeViewName('  My   bugs ')).toBe('My bugs');
    bad(() => V.normalizeViewName('  '), /name is required/);
    bad(() => V.normalizeViewName(5), /name is required/);
    bad(() => V.normalizeViewName('x'.repeat(500)), /at most/);
    expect(V.nameKeyOf(' BUGS  list ')).toBe('bugs list');
  });

  it('TC-UNIT-VIEWS-003 filters: stripped and unknown keys, lists, numbers, booleans and dates', () => {
    const r = V.sanitizeViewFilters({ projectId: ID, page: 2, bogus: 'x', assigneeId: ['me', 'unassigned'], isBlocked: true, dueFrom: '2026-01-31', priority: 'high', empty: null }, 'list');
    expect(r.filters).toMatchObject({ assigneeId: 'me,unassigned', isBlocked: 'true', dueFrom: '2026-01-31', priority: 'high' });
    expect(r.ignored).toEqual(expect.arrayContaining(['bogus']));
    expect(r.filters).not.toHaveProperty('projectId');
    expect(V.sanitizeViewFilters(undefined, 'list')).toEqual({ filters: {}, ignored: [] });
    expect(V.sanitizeViewFilters({ assigneeId: 'me' }, 'my_tasks').ignored).toEqual(['assigneeId']);
    expect(V.sanitizeViewFilters({ includeCompleted: 'true' }, 'gantt').filters).toEqual({ includeCompleted: 'true' });
  });

  it.each([
    [[], /filters must be an object/],
    ['x', /filters must be an object/],
    [{ isBlocked: 'maybe' }, /use true or false/],
    [{ dueFrom: '2026-02-30' }, /YYYY-MM-DD/],
    [{ assigneeId: 'bob' }, /use an id/],
    [{ reporterId: 'nobody' }, /use an id/],
    [{ sprintId: `${ID},${ID}` }, /takes one value/],
    [{ parentTaskId: 'x' }, /use an id/],
    [{ relatedModule: 'pizzas' }, /Invalid relatedModule/],
    [{ labelsMatch: 'some' }, /use any or all/],
    [{ linkedTo: 'has spaces!' }, /Invalid linkedTo/],
    [{ priority: 'x'.repeat(501) }, /at most 500/],
    [{ priority: { $ne: 1 } }, /not an object/],
    [{ priority: [{}] }, /plain values/],
    [{ priority: Infinity }, /finite number/],
  ])('TC-UNIT-VIEWS-004 filter %j is rejected', (filters, msg) => bad(() => V.sanitizeViewFilters(filters, 'list'), msg));

  it('TC-UNIT-VIEWS-005 "active" sprint needs a project', () => {
    expect(V.sanitizeViewFilters({ sprintId: 'active' }, 'board').filters.sprintId).toBe('active');
    bad(() => V.sanitizeViewFilters({ sprintId: 'active' }, 'my_tasks'), /needs a project/);
  });

  it('TC-UNIT-VIEWS-006 sort, groupBy, columns, booleans and order', () => {
    expect(V.parseViewSort('-priority,dueDate')).toBe('-priority,dueDate');
    expect(V.parseViewSort('')).toBeNull();
    expect(V.parseViewSort(' , ')).toBeNull();
    bad(() => V.parseViewSort(5), /must be a string/);
    bad(() => V.parseViewSort('a,b,c,d'), /at most 3/);
    bad(() => V.parseViewSort('vibes'), /Unknown sort field/);
    bad(() => V.parseViewSort('dueDate,-dueDate'), /twice/);
    expect(V.parseViewGroupBy('status', 'list')).toBe('status');
    expect(V.parseViewGroupBy('none', 'list')).toBeNull();
    bad(() => V.parseViewGroupBy('status', 'gantt'), /doesn't apply/);
    bad(() => V.parseViewGroupBy('status', 'board'), /Invalid groupBy/);
    expect(V.parseViewColumns(undefined)).toBeUndefined();
    expect(V.parseViewColumns(null)).toEqual([]);
    expect(V.parseViewColumns([VIEW_COLUMNS[0], VIEW_COLUMNS[0]])).toEqual([VIEW_COLUMNS[0]]);
    bad(() => V.parseViewColumns('x'), /must be an array/);
    bad(() => V.parseViewColumns(['nope']), /Unknown column/);
    expect(V.parseBoolField('true', 'isShared')).toBe(true);
    expect(V.parseBoolField(false, 'isShared')).toBe(false);
    bad(() => V.parseBoolField('yes', 'isShared'), /true or false/);
    expect(V.parseOrder('3')).toBe(3);
    bad(() => V.parseOrder('x'), /order must be a number/);
    bad(() => V.parseOrder(1e9), /order must be a number/);
  });

  it('TC-UNIT-VIEWS-007 edit rights, serialisation and dropdown ordering', () => {
    expect(V.canEditView({ isOwn: true, isShared: false, canManageProject: false })).toBe(true);
    expect(V.canEditView({ isOwn: false, isShared: true, canManageProject: true })).toBe(true);
    expect(V.canEditView({ isOwn: false, isShared: false, canManageProject: true })).toBe(false);
    const s = V.serializeView({ _id: ID, name: 'Bugs', scope: 'list', projectId: ID, ownerId: 'u1', isShared: 1 }, { userId: 'u1', defaultViewId: ID, canEdit: true });
    expect(s).toMatchObject({ isOwn: true, isDefault: true, isShared: true, filters: {}, columns: [], sort: null, order: 0, owner: { name: null } });
    const views = [{ _id: 'b', order: 1, createdAt: '2026-01-02' }, { _id: 'a', order: 1, createdAt: '2026-01-02' }, { _id: 'c', order: 0 }];
    expect(views.sort(V.compareViews).map((v) => v._id)).toEqual(['c', 'a', 'b']);
  });
});
