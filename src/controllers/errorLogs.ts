import { Request, Response } from 'express';
import mongoose from 'mongoose';
import ErrorLog from '../models/ErrorLog';

const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LIST_FIELDS = '-stack -body -responseBody -query'; // heavy fields only on the detail call

function parseDate(v: unknown): Date | null | undefined {
  if (v === undefined || v === '') return undefined;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Builds the Mongo filter shared by list + summary. Returns an error string on bad input. */
function buildFilter(q: Record<string, any>): { filter: Record<string, any> } | { error: string } {
  const filter: Record<string, any> = {};
  if (q.statusCode !== undefined) {
    const n = Number(q.statusCode);
    if (!Number.isInteger(n) || n < 500 || n > 599) return { error: 'statusCode must be 500-599' };
    filter.statusCode = n;
  }
  if (q.source !== undefined) {
    if (!['http', 'process', 'job'].includes(String(q.source))) return { error: 'source must be http, process or job' };
    filter.source = String(q.source);
  }
  if (q.level !== undefined) {
    if (!['error', 'fatal'].includes(String(q.level))) return { error: 'level must be error or fatal' };
    filter.level = String(q.level);
  }
  if (q.resolved !== undefined) {
    if (!['true', 'false'].includes(String(q.resolved))) return { error: 'resolved must be true or false' };
    filter.resolved = String(q.resolved) === 'true';
  }
  if (q.method) filter.method = String(q.method).toUpperCase();
  if (q.route) filter.route = String(q.route);
  if (q.path) filter.path = { $regex: escapeRegex(String(q.path).slice(0, 200)), $options: 'i' };
  if (q.workspaceId) filter.workspaceId = String(q.workspaceId);
  if (q.userId) filter.userId = String(q.userId);
  if (q.requestId) filter.requestId = String(q.requestId);
  if (q.fingerprint) filter.fingerprint = String(q.fingerprint);
  if (q.jobName) filter.jobName = String(q.jobName);
  if (q.search) filter.message = { $regex: escapeRegex(String(q.search).slice(0, 200)), $options: 'i' };

  const from = parseDate(q.from);
  const to = parseDate(q.to);
  if (from === null || to === null) return { error: 'from/to must be valid dates (ISO 8601)' };
  if (from || to) filter.createdAt = { ...(from && { $gte: from }), ...(to && { $lte: to }) };
  return { filter };
}

export async function listErrorLogs(req: Request, res: Response): Promise<void> {
  try {
    const built = buildFilter(req.query as any);
    if ('error' in built) { res.status(400).json({ message: built.error }); return; }
    const page = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '25'), 10) || 25));

    const [items, total] = await Promise.all([
      ErrorLog.find(built.filter).select(LIST_FIELDS).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      ErrorLog.countDocuments(built.filter),
    ]);
    res.json({ items, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (err: any) {
    console.error('[error-logs/list]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

export async function getErrorLog(req: Request, res: Response): Promise<void> {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const row = await ErrorLog.findById(req.params.id).lean();
    if (!row) { res.status(404).json({ message: 'Error log not found' }); return; }
    res.json(row);
  } catch (err: any) {
    console.error('[error-logs/get]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/** Same failure grouped: "what is failing most". Defaults to the last 24h, unresolved only. */
export async function errorLogSummary(req: Request, res: Response): Promise<void> {
  try {
    const q: Record<string, any> = { ...req.query };
    if (q.from === undefined) q.from = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    if (q.resolved === undefined) q.resolved = 'false';
    const built = buildFilter(q);
    if ('error' in built) { res.status(400).json({ message: built.error }); return; }
    const top = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '50'), 10) || 50));

    const [groups, byStatus, totals] = await Promise.all([
      ErrorLog.aggregate([
        { $match: built.filter },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: '$fingerprint',
            count: { $sum: 1 },
            statusCode: { $first: '$statusCode' },
            source: { $first: '$source' },
            method: { $first: '$method' },
            route: { $first: { $ifNull: ['$route', '$path'] } },
            jobName: { $first: '$jobName' },
            message: { $first: '$message' },
            errorName: { $first: '$errorName' },
            lastSeen: { $first: '$createdAt' },
            firstSeen: { $last: '$createdAt' },
            lastLogId: { $first: '$_id' },
            workspaces: { $addToSet: '$workspaceId' },
            users: { $addToSet: '$userId' },
          },
        },
        {
          $project: {
            _id: 0, fingerprint: '$_id', count: 1, statusCode: 1, source: 1, method: 1, route: 1, jobName: 1,
            message: 1, errorName: 1, lastSeen: 1, firstSeen: 1, lastLogId: 1,
            affectedWorkspaces: { $size: { $setDifference: ['$workspaces', [null]] } },
            affectedUsers: { $size: { $setDifference: ['$users', [null]] } },
          },
        },
        { $sort: { count: -1, lastSeen: -1 } },
        { $limit: top },
      ]),
      ErrorLog.aggregate([{ $match: built.filter }, { $group: { _id: '$statusCode', count: { $sum: 1 } } }, { $sort: { count: -1 } }]),
      ErrorLog.countDocuments(built.filter),
    ]);

    res.json({
      range: { from: built.filter.createdAt?.$gte ?? null, to: built.filter.createdAt?.$lte ?? null },
      total: totals,
      byStatus: byStatus.map((s: any) => ({ statusCode: s._id ?? null, count: s.count })),
      groups,
    });
  } catch (err: any) {
    console.error('[error-logs/summary]', err);
    res.status(500).json({ message: 'Server error' });
  }
}

/** Body: { resolved?: boolean (default true), allWithSameFingerprint?: boolean } */
export async function resolveErrorLog(req: Request, res: Response): Promise<void> {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(400).json({ message: 'Invalid id' }); return; }
    const resolved = req.body?.resolved === undefined ? true : req.body.resolved === true;
    if (req.body?.resolved !== undefined && typeof req.body.resolved !== 'boolean') {
      res.status(400).json({ message: 'resolved must be a boolean' }); return;
    }
    const row = await ErrorLog.findById(req.params.id).select('fingerprint').lean();
    if (!row) { res.status(404).json({ message: 'Error log not found' }); return; }

    // By fingerprint, touch only rows that are in the OTHER state, so rows already resolved keep their original resolvedAt / resolvedBy.
    const filter = req.body?.allWithSameFingerprint === true ? { fingerprint: row.fingerprint, resolved: !resolved } : { _id: row._id };
    const userId = (req as any).userId;
    const update = resolved
      ? { $set: { resolved: true, resolvedAt: new Date(), ...(mongoose.isValidObjectId(userId) && { resolvedBy: userId }) } }
      : { $set: { resolved: false }, $unset: { resolvedAt: '', resolvedBy: '' } };
    const result = await ErrorLog.updateMany(filter, update);
    res.json({ updated: result.modifiedCount, resolved });
  } catch (err: any) {
    console.error('[error-logs/resolve]', err);
    res.status(500).json({ message: 'Server error' });
  }
}
