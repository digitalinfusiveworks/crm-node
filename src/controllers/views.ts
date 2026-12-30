import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { SavedView, SavedViewDefault, VIEW_SCOPES, VIEW_LIMIT_PER_SCREEN, type ViewScope } from '../models/SavedView';
import TeamMember from '../models/TeamMember';
import User from '../models/User';
import { sendErrorResponse } from '../utils/errorResponse';
import { findVisibleProject, canWriteProject } from '../utils/projectVisibility';
import { currentActor } from '../services/projectHelpers';
import {
  ViewError, isProjectScope, parseScope, parseViewProjectId, normalizeViewName, nameKeyOf,
  sanitizeViewFilters, parseViewSort, parseViewGroupBy, parseViewColumns, parseBoolField, parseOrder,
  canEditView, serializeView, compareViews,
} from '../services/savedViews';

/**
 * Saved views (handover §9) — five endpoints under /api/views.
 *
 * Who sees what:
 *   - your own views, on screens you can open;
 *   - the SHARED views of a project you can see.
 * Another person's personal view is invisible to you (404, not 403), so its
 * existence and name don't leak.
 *
 * Who changes what: personal views are owner-only; a shared view can also be
 * edited or deleted by whoever manages the project. Defaults are per person
 * (SavedViewDefault) — making a shared view your default changes nothing for
 * anyone else.
 */

const meOf = (req: Request) => String((req as any).userId);
const wsOf = (req: Request) => (req as any).workspaceId;

function fail(res: Response, err: any, tag: string): void {
  if (err instanceof ViewError) {
    res.status(err.status).json({ message: err.message, ...(err.code ? { code: err.code } : {}), ...(err.extra || {}) });
    return;
  }
  sendErrorResponse(res, err, tag);
}

/** The project behind a screen, if the caller can see it. */
async function visibleProjectOr404(req: Request, projectId: string | null): Promise<any | null> {
  if (!projectId) return null;
  const project = await findVisibleProject(req, wsOf(req), projectId);
  if (!project) throw new ViewError('Project not found', 404);
  return project;
}

/**
 * A view the caller may see, as a document they can save. Returns the
 * project too (null for My Tasks, or when the owner has since lost access to
 * it — they can still tidy up their own views).
 */
async function loadViewForCaller(req: Request, viewId: string): Promise<{ view: any; project: any | null; isOwn: boolean }> {
  if (!mongoose.isValidObjectId(viewId)) throw new ViewError('View not found', 404);
  const view = await SavedView.findOne({ _id: viewId, workspaceId: wsOf(req), isDeleted: false });
  if (!view) throw new ViewError('View not found', 404);

  const isOwn = String(view.ownerId) === meOf(req);
  if (!isOwn && !view.isShared) throw new ViewError('View not found', 404);

  const project = view.projectId ? await findVisibleProject(req, wsOf(req), String(view.projectId)) : null;
  if (!isOwn && !project) throw new ViewError('View not found', 404);
  return { view, project, isOwn };
}

const screenKey = (req: Request, view: { scope: string; projectId?: any }): Record<string, any> => ({
  workspaceId: wsOf(req),
  userId: meOf(req),
  scope: view.scope,
  projectId: view.projectId ?? null,
});

/** Make `view` the caller's default for its screen. Returns the id it replaced, if any. */
async function makeDefault(req: Request, view: any): Promise<string | null> {
  const key = screenKey(req, view);
  const upsert = () => SavedViewDefault.findOneAndUpdate(
    key, { $set: { viewId: view._id } }, { upsert: true, returnDocument: 'before', setDefaultsOnInsert: true },
  ).lean();
  let prev: any;
  try {
    prev = await upsert();
  } catch (e: any) {
    // Two clicks racing on the unique index: the second one updates.
    if (e?.code !== 11000) throw e;
    prev = await upsert();
  }
  return prev && String(prev.viewId) !== String(view._id) ? String(prev.viewId) : null;
}

async function clearDefault(req: Request, view: any): Promise<void> {
  await SavedViewDefault.deleteOne({ ...screenKey(req, view), viewId: view._id });
}

async function defaultIdFor(req: Request, view: any): Promise<string | null> {
  const row: any = await SavedViewDefault.findOne(screenKey(req, view)).select('viewId').lean();
  return row ? String(row.viewId) : null;
}

async function ownerNames(rows: any[]): Promise<Map<string, string>> {
  const users = new Set<string>();
  const members = new Set<string>();
  for (const r of rows) (r.ownerModel === 'User' ? users : members).add(String(r.ownerId));
  const [u, m] = await Promise.all([
    users.size ? User.find({ _id: { $in: [...users] } }).select('name').lean() : Promise.resolve([]),
    members.size ? TeamMember.find({ _id: { $in: [...members] } }).select('name').lean() : Promise.resolve([]),
  ]);
  return new Map([...(u as any[]), ...(m as any[])].map((p) => [String(p._id), p.name]));
}

async function ownerNameOf(view: any): Promise<string | null> {
  return (await ownerNames([view])).get(String(view.ownerId)) ?? null;
}

/** 409 body for a name the owner already uses on this screen. */
async function nameClash(view: Record<string, any>, nameKey: string, exceptId?: any) {
  const filter: Record<string, any> = {
    workspaceId: view.workspaceId, ownerId: view.ownerId, scope: view.scope, projectId: view.projectId ?? null,
    nameKey, isDeleted: false,
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  };
  return SavedView.findOne(filter).select('_id name').lean();
}

function clashError(clash: any): ViewError {
  return new ViewError(
    `You already have a view called "${clash.name}" here. Overwrite it, or pick another name.`,
    409, 'VIEW_NAME_TAKEN', { viewId: String(clash._id) },
  );
}

// ─── GET /api/views ─────────────────────────────────────────────────────────

export async function listViews(req: Request, res: Response): Promise<void> {
  try {
    const me = meOf(req);
    // projectId omitted → My Tasks views; scope omitted → every scope of that screen family.
    let scopes: ViewScope[];
    let projectId: string | null;
    if (req.query.scope !== undefined && req.query.scope !== '') {
      const scope = parseScope(req.query.scope);
      scopes = [scope];
      projectId = parseViewProjectId(req.query.projectId, scope);
    } else if (req.query.projectId) {
      scopes = VIEW_SCOPES.filter(isProjectScope);
      projectId = parseViewProjectId(req.query.projectId, 'list');
    } else {
      scopes = ['my_tasks'];
      projectId = null;
    }
    const project = await visibleProjectOr404(req, projectId);

    const rows: any[] = await SavedView.find({
      workspaceId: wsOf(req), projectId, scope: { $in: scopes }, isDeleted: false,
      $or: projectId ? [{ ownerId: me }, { isShared: true }] : [{ ownerId: me }],
    }).lean();

    const defaults: any[] = await SavedViewDefault.find({
      workspaceId: wsOf(req), userId: me, projectId, scope: { $in: scopes },
    }).select('scope viewId').lean();
    const defaultByScope = new Map(defaults.map((d) => [d.scope, String(d.viewId)]));

    const canManageProject = project ? await canWriteProject(req, project, 'manage') : false;
    const names = await ownerNames(rows);

    const views = rows.sort(compareViews).map((v) => {
      const isOwn = String(v.ownerId) === me;
      return serializeView(v, {
        userId: me,
        defaultViewId: defaultByScope.get(v.scope) ?? null,
        canEdit: canEditView({ isOwn, isShared: !!v.isShared, canManageProject }),
        ownerName: names.get(String(v.ownerId)) ?? null,
      });
    });

    res.json({
      views,
      total: views.length,
      // The view to open on this screen — already resolved for the caller.
      // A default whose view was deleted or un-shared simply isn't found.
      ...(scopes.length === 1 ? { defaultViewId: views.find((v) => v.isDefault)?._id ?? null } : {}),
    });
  } catch (err: any) {
    fail(res, err, '[views/list]');
  }
}

// ─── POST /api/views ────────────────────────────────────────────────────────

export async function createView(req: Request, res: Response): Promise<void> {
  try {
    const body = req.body ?? {};
    const me = meOf(req);

    // Every cheap check first: a bad request never costs a round trip.
    const name = normalizeViewName(body.name);
    const scope = parseScope(body.scope);
    const projectId = parseViewProjectId(body.projectId, scope);
    const { filters, ignored } = sanitizeViewFilters(body.filters, scope);
    const sort = parseViewSort(body.sort);
    const groupBy = parseViewGroupBy(body.groupBy, scope);
    const columns = parseViewColumns(body.columns) ?? [];
    const isShared = body.isShared === undefined ? false : parseBoolField(body.isShared, 'isShared');
    const isDefault = body.isDefault === undefined ? false : parseBoolField(body.isDefault, 'isDefault');
    const order = body.order === undefined ? null : parseOrder(body.order);
    if (isShared && !isProjectScope(scope)) {
      throw new ViewError("My Tasks views are personal — they can't be shared", 422);
    }

    const project = await visibleProjectOr404(req, projectId);
    if (isShared && !(await canWriteProject(req, project, 'member'))) {
      throw new ViewError('Sharing a view needs write access to this project. Save it as a personal view instead.', 403);
    }

    const actor = currentActor(req);
    const screen: Record<string, any> = { workspaceId: wsOf(req), ownerId: me, scope, projectId };
    const nameKey = nameKeyOf(name);

    const clash = await nameClash(screen, nameKey);
    if (clash) throw clashError(clash);

    const count = await SavedView.countDocuments({ ...screen, isDeleted: false });
    if (count >= VIEW_LIMIT_PER_SCREEN) {
      throw new ViewError(
        `You can keep up to ${VIEW_LIMIT_PER_SCREEN} views on one screen. Delete one you no longer use, or update an existing view.`,
        422, 'VIEW_LIMIT_REACHED', { limit: VIEW_LIMIT_PER_SCREEN },
      );
    }

    // New views go to the end of the caller's list unless an order was given.
    let nextOrder: number;
    if (order !== null) nextOrder = order;
    else {
      const last: any = await SavedView.findOne({ ...screen, isDeleted: false }).sort({ order: -1 }).select('order').lean();
      nextOrder = (last?.order ?? 0) + 1;
    }

    let view: any;
    try {
      view = await SavedView.create({
        ...screen, ownerModel: actor.model,
        name, nameKey, filters, sort, groupBy, columns, isShared, order: nextOrder,
      });
    } catch (e: any) {
      if (e?.code !== 11000) throw e;
      // Lost a race with a save of the same name in another tab.
      const raced = await nameClash(screen, nameKey);
      throw raced ? clashError(raced) : e;
    }

    if (isDefault) await makeDefault(req, view);

    res.status(201).json({
      view: serializeView(view.toObject(), {
        userId: me, defaultViewId: isDefault ? String(view._id) : null, canEdit: true, ownerName: await ownerNameOf(view),
      }),
      ...(ignored.length ? { ignoredFilters: ignored } : {}),
    });
  } catch (err: any) {
    fail(res, err, '[views/create]');
  }
}

// ─── PUT /api/views/:viewId ─────────────────────────────────────────────────

export async function updateView(req: Request, res: Response): Promise<void> {
  try {
    const body = req.body ?? {};
    const me = meOf(req);
    const { view, project, isOwn } = await loadViewForCaller(req, String(req.params.viewId));

    const canManageProject = project ? await canWriteProject(req, project, 'manage') : false;
    if (!canEditView({ isOwn, isShared: !!view.isShared, canManageProject })) {
      throw new ViewError(view.isShared
        ? 'Only the person who saved this view or a project manager can change it'
        : 'Only the person who saved this view can change it', 403);
    }

    // A view belongs to one screen for life — "Save as new view" instead.
    if (body.scope !== undefined && String(body.scope) !== view.scope) {
      throw new ViewError("A view's screen can't change. Save it as a new view instead.", 422);
    }
    if (body.projectId !== undefined && String(body.projectId ?? '') !== String(view.projectId ?? '')) {
      throw new ViewError("A view's project can't change. Save it as a new view instead.", 422);
    }

    // Parse everything before writing anything.
    const changed: string[] = [];
    let ignored: string[] = [];
    let nextName: string | undefined;
    if (body.name !== undefined) nextName = normalizeViewName(body.name);
    const nextFilters = body.filters !== undefined ? sanitizeViewFilters(body.filters, view.scope) : undefined;
    const nextSort = body.sort !== undefined ? parseViewSort(body.sort) : undefined;
    const nextGroupBy = body.groupBy !== undefined ? parseViewGroupBy(body.groupBy, view.scope) : undefined;
    const nextColumns = parseViewColumns(body.columns);
    const nextOrder = body.order !== undefined ? parseOrder(body.order) : undefined;
    const nextShared = body.isShared !== undefined ? parseBoolField(body.isShared, 'isShared') : undefined;
    const nextDefault = body.isDefault !== undefined ? parseBoolField(body.isDefault, 'isDefault') : undefined;

    if (nextShared === true && !view.isShared) {
      if (!isProjectScope(view.scope)) throw new ViewError("My Tasks views are personal — they can't be shared", 422);
      if (!project || !(await canWriteProject(req, project, 'member'))) {
        throw new ViewError('Sharing a view needs write access to this project', 403);
      }
    }

    if (nextName !== undefined && nextName !== view.name) {
      const key = nameKeyOf(nextName);
      if (key !== view.nameKey) {
        const clash = await nameClash(view, key, view._id);
        if (clash) throw clashError(clash);
      }
      view.name = nextName;
      view.nameKey = key;
      changed.push('name');
    }
    if (nextFilters) {
      view.filters = nextFilters.filters;
      view.markModified('filters');
      ignored = nextFilters.ignored;
      changed.push('filters');
    }
    if (nextSort !== undefined) { view.sort = nextSort; changed.push('sort'); }
    if (nextGroupBy !== undefined) { view.groupBy = nextGroupBy; changed.push('groupBy'); }
    if (nextColumns !== undefined) { view.columns = nextColumns; changed.push('columns'); }
    if (nextOrder !== undefined) { view.order = nextOrder; changed.push('order'); }
    const unshared = nextShared === false && view.isShared;
    if (nextShared !== undefined && nextShared !== view.isShared) { view.isShared = nextShared; changed.push('isShared'); }

    if (changed.length) {
      try {
        await view.save();
      } catch (e: any) {
        if (e?.code !== 11000) throw e;
        const raced = await nameClash(view, view.nameKey, view._id);
        throw raced ? clashError(raced) : e;
      }
    }

    // Un-sharing drops the view off everyone else's screen — their default included.
    if (unshared) await SavedViewDefault.deleteMany({ viewId: view._id, userId: { $ne: view.ownerId } });
    if (nextDefault === true) await makeDefault(req, view);
    if (nextDefault === false) await clearDefault(req, view);

    res.json({
      view: serializeView(view.toObject(), {
        userId: me,
        defaultViewId: await defaultIdFor(req, view),
        canEdit: canEditView({ isOwn, isShared: !!view.isShared, canManageProject }),
        ownerName: await ownerNameOf(view),
      }),
      changed,
      ...(ignored.length ? { ignoredFilters: ignored } : {}),
    });
  } catch (err: any) {
    fail(res, err, '[views/update]');
  }
}

// ─── DELETE /api/views/:viewId ──────────────────────────────────────────────

export async function deleteView(req: Request, res: Response): Promise<void> {
  try {
    const { view, project, isOwn } = await loadViewForCaller(req, String(req.params.viewId));
    const canManageProject = project ? await canWriteProject(req, project, 'manage') : false;
    if (!canEditView({ isOwn, isShared: !!view.isShared, canManageProject })) {
      throw new ViewError(view.isShared
        ? 'Only the person who saved this view or a project manager can delete it'
        : 'Only the person who saved this view can delete it', 403);
    }

    // Soft delete. The unique name index is partial on isDeleted: false, so
    // the name is free again straight away.
    view.isDeleted = true;
    view.deletedAt = new Date();
    await view.save();
    await SavedViewDefault.deleteMany({ viewId: view._id });

    res.json({ message: `Deleted view "${view.name}"`, viewId: String(view._id) });
  } catch (err: any) {
    fail(res, err, '[views/delete]');
  }
}

// ─── PATCH /api/views/:viewId/default ───────────────────────────────────────

export async function setDefaultView(req: Request, res: Response): Promise<void> {
  try {
    const body = req.body ?? {};
    const isDefault = body.isDefault === undefined ? true : parseBoolField(body.isDefault, 'isDefault');
    // Anyone who can SEE the view may pin it for themselves.
    const { view } = await loadViewForCaller(req, String(req.params.viewId));

    let previousDefaultViewId: string | null = null;
    if (isDefault) previousDefaultViewId = await makeDefault(req, view);
    else await clearDefault(req, view);

    res.json({
      viewId: String(view._id),
      scope: view.scope,
      projectId: view.projectId ? String(view.projectId) : null,
      isDefault,
      previousDefaultViewId,
    });
  } catch (err: any) {
    fail(res, err, '[views/default]');
  }
}
