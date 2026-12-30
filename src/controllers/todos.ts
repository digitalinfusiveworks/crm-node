import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Todo, { TODO_PRIORITIES } from '../models/Todo';
import Note from '../models/Note';
import { sendErrorResponse } from '../utils/errorResponse';
import { currentActor } from '../services/projectHelpers';
import { between } from '../utils/lexoRank';
import { istDateKey } from '../utils/istDate';

export const MAX_OPEN_TODOS = 1000;

/** Every query goes through this: workspace AND owner, taken from the token only. */
const mine = (req: Request) => ({ workspaceId: (req as any).workspaceId, ownerId: currentActor(req).id });
const notFound = (res: Response) => { res.status(404).json({ message: 'To-do not found' }); };
const bad = (res: Response, field: string, message: string) => { res.status(400).json({ message, field }); };

function validDateKey(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

async function overLimit(req: Request, res: Response): Promise<boolean> {
  const open = await Todo.countDocuments({ ...mine(req), isDeleted: false, done: false });
  if (open < MAX_OPEN_TODOS) return false;
  res.status(409).json({ message: `You have ${MAX_OPEN_TODOS.toLocaleString('en-IN')} open to-dos`, code: 'TODO_LIMIT' });
  return true;
}

/** Validates the editable fields present in the body. Returns null after answering with an error. */
async function readFields(req: Request, res: Response): Promise<Record<string, any> | null> {
  const body = req.body ?? {};
  const out: Record<string, any> = {};
  if (body.title !== undefined) {
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > 200) { bad(res, 'title', 'Title is required (up to 200 characters)'); return null; }
    out.title = title;
  }
  if (body.details !== undefined) {
    if (typeof body.details !== 'string' || body.details.length > 2000) { bad(res, 'details', 'Details can be up to 2000 characters'); return null; }
    out.details = body.details;
  }
  if (body.priority !== undefined) {
    if (!TODO_PRIORITIES.includes(body.priority)) { bad(res, 'priority', `Priority must be one of: ${TODO_PRIORITIES.join(', ')}`); return null; }
    out.priority = body.priority;
  }
  if (body.dueDateKey !== undefined) {
    if (body.dueDateKey !== null && body.dueDateKey !== '' && !validDateKey(body.dueDateKey)) { bad(res, 'dueDateKey', 'Due date must be YYYY-MM-DD'); return null; }
    out.dueDateKey = body.dueDateKey || null;
  }
  if (body.remindAt !== undefined) {
    if (body.remindAt === null || body.remindAt === '') out.remindAt = null;
    else {
      const at = typeof body.remindAt === 'string' ? new Date(body.remindAt) : null;
      if (!at || Number.isNaN(at.getTime())) { bad(res, 'remindAt', 'Reminder time is not valid'); return null; }
      out.remindAt = at;
    }
  }
  if (body.emailReminder !== undefined) out.emailReminder = body.emailReminder === true;
  if (body.noteId !== undefined) {
    if (!body.noteId) out.noteId = null;
    else {
      if (!mongoose.isValidObjectId(body.noteId) || !(await Note.exists({ ...mine(req), _id: body.noteId, isDeleted: false }))) {
        bad(res, 'noteId', 'Note not found'); return null;
      }
      out.noteId = body.noteId;
    }
  }
  return out;
}

export async function listTodos(req: Request, res: Response): Promise<void> {
  try {
    const view = String(req.query.view || 'today');
    const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit || '50'), 10) || 50));
    const today = istDateKey(new Date());
    const filter: Record<string, any> = { ...mine(req), isDeleted: false, done: view === 'done' };
    let sort: Record<string, 1 | -1> = { order: 1, _id: 1 };
    if (view === 'today') filter.dueDateKey = { $ne: null, $lte: today };
    else if (view === 'upcoming') { filter.dueDateKey = { $gt: today }; sort = { dueDateKey: 1, order: 1 }; }
    else if (view === 'done') sort = { doneAt: -1, _id: -1 };
    else if (view !== 'all') { bad(res, 'view', 'view must be today, upcoming, all or done'); return; }

    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ title: rx }, { details: rx }];
    }
    // ?id= lets a reminder link open one to-do whichever tab it now belongs to.
    if (typeof req.query.id === 'string') {
      if (!mongoose.isValidObjectId(req.query.id)) return notFound(res);
      const one = await Todo.findOne({ ...mine(req), _id: req.query.id, isDeleted: false }).lean();
      if (!one) return notFound(res);
      res.json({ todos: [one], total: 1, page: 1, limit });
      return;
    }

    const [todos, total] = await Promise.all([
      Todo.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).lean(),
      Todo.countDocuments(filter),
    ]);
    res.json({ todos, total, page, limit });
  } catch (err) {
    sendErrorResponse(res, err, '[todos/list]');
  }
}

export async function todoSummary(req: Request, res: Response): Promise<void> {
  try {
    const base = { ...mine(req), isDeleted: false, done: false };
    const today = istDateKey(new Date());
    const [overdue, dueToday, open] = await Promise.all([
      Todo.countDocuments({ ...base, dueDateKey: { $ne: null, $lt: today } }),
      Todo.countDocuments({ ...base, dueDateKey: today }),
      Todo.countDocuments(base),
    ]);
    res.json({ overdue, today: dueToday, open });
  } catch (err) {
    sendErrorResponse(res, err, '[todos/summary]');
  }
}

export async function createTodo(req: Request, res: Response): Promise<void> {
  try {
    if (req.body?.title === undefined) { bad(res, 'title', 'Title is required (up to 200 characters)'); return; }
    const fields = await readFields(req, res);
    if (!fields) return;
    if (fields.remindAt && fields.remindAt.getTime() <= Date.now()) { bad(res, 'remindAt', 'Reminder time is in the past'); return; }
    if (await overLimit(req, res)) return;
    // New items go to the top, where the person who just typed it can see it.
    const first = await Todo.findOne({ ...mine(req), isDeleted: false }).sort({ order: 1 }).select('order').lean();
    const todo = await Todo.create({
      ...fields,
      ...mine(req),
      ownerModel: currentActor(req).model,
      order: between(null, first?.order ?? null),
    });
    res.status(201).json({ todo });
  } catch (err) {
    sendErrorResponse(res, err, '[todos/create]');
  }
}

export async function updateTodo(req: Request, res: Response): Promise<void> {
  try {
    const todo = await Todo.findOne({ ...mine(req), _id: req.params.id, isDeleted: false });
    if (!todo) return notFound(res);
    const fields = await readFields(req, res);
    if (!fields) return;

    if (fields.remindAt !== undefined) {
      const changed = (fields.remindAt?.getTime() ?? null) !== (todo.remindAt?.getTime() ?? null);
      if (changed) {
        if (fields.remindAt && fields.remindAt.getTime() <= Date.now()) { bad(res, 'remindAt', 'Reminder time is in the past'); return; }
        fields.reminderSentAt = null;
      }
    }
    if (typeof req.body?.done === 'boolean' && req.body.done !== todo.done) {
      if (!req.body.done && await overLimit(req, res)) return;
      fields.done = req.body.done;
      fields.doneAt = req.body.done ? new Date() : null;
    }
    todo.set(fields);
    await todo.save();
    res.json({ todo });
  } catch (err) {
    sendErrorResponse(res, err, '[todos/update]');
  }
}

/** beforeId = the item that should end up above this one, afterId = the one below (as Tasks does). */
export async function moveTodo(req: Request, res: Response): Promise<void> {
  try {
    const todo = await Todo.findOne({ ...mine(req), _id: req.params.id, isDeleted: false });
    if (!todo) return notFound(res);
    const { beforeId, afterId } = req.body ?? {};
    const rankOf = async (id: unknown): Promise<string | null> => {
      if (!id || !mongoose.isValidObjectId(id)) return null;
      const t = await Todo.findOne({ ...mine(req), _id: id as string, isDeleted: false }).select('order').lean();
      return t?.order ?? null;
    };
    const [above, below] = await Promise.all([rankOf(beforeId), rankOf(afterId)]);
    if (!above && !below) { bad(res, 'beforeId', 'Say which to-do it goes before or after'); return; }
    todo.order = between(above, below);
    await todo.save();
    res.json({ todo });
  } catch (err) {
    sendErrorResponse(res, err, '[todos/move]');
  }
}

export async function deleteTodo(req: Request, res: Response): Promise<void> {
  try {
    const todo = await Todo.findOneAndUpdate(
      { ...mine(req), _id: req.params.id, isDeleted: false },
      { isDeleted: true, deletedAt: new Date() },
      { returnDocument: 'after' },
    );
    if (!todo) return notFound(res);
    res.json({ ok: true });
  } catch (err) {
    sendErrorResponse(res, err, '[todos/delete]');
  }
}

export async function restoreTodo(req: Request, res: Response): Promise<void> {
  try {
    const todo = await Todo.findOne({ ...mine(req), _id: req.params.id, isDeleted: true });
    if (!todo) return notFound(res);
    if (!todo.done && await overLimit(req, res)) return;
    todo.isDeleted = false;
    todo.deletedAt = null;
    await todo.save();
    res.json({ todo });
  } catch (err) {
    sendErrorResponse(res, err, '[todos/restore]');
  }
}
