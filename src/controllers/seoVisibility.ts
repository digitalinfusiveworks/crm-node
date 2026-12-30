import { Request, Response } from 'express';
import mongoose from 'mongoose';
import SuperAdmin from '../models/SuperAdmin';
import AdminStaff from '../models/AdminStaff';
import * as svc from '../services/seoVisibility/service';
import { ConfigError, KNOWN_AGENTS } from '../services/seoVisibility/config';

async function actorOf(req: Request): Promise<svc.Actor> {
  const id = String((req as any).userId || '');
  const isSuperAdmin = (req as any).accountType === 'superadmin';
  const staff = (req as any).adminStaff;
  let name = staff?.name as string | undefined;
  if (!name && id && mongoose.isValidObjectId(id)) {
    const sa = await SuperAdmin.findById(id).select('name').lean();
    name = (sa as any)?.name;
    if (!name) { const st = await AdminStaff.findById(id).select('name').lean(); name = (st as any)?.name; }
  }
  return { id, name: name || 'Admin', isSuperAdmin };
}

function fail(res: Response, err: any): void {
  if (err instanceof svc.HttpError) { res.status(err.status).json({ message: err.message, code: err.code, details: err.details }); return; }
  if (err instanceof ConfigError) { res.status(400).json({ message: 'Invalid settings', code: 'INVALID_CONFIG', details: err.problems }); return; }
  console.error('[seo-visibility]', err);
  res.status(500).json({ message: 'Server error' });
}

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => { fn(req, res).catch((e) => fail(res, e)); };

export const state = wrap(async (_req, res) => { res.json({ ...(await svc.getState()), agents: KNOWN_AGENTS }); });

export const saveDraft = wrap(async (req, res) => { res.json(await svc.saveDraft(req.body, await actorOf(req))); });
export const discardDraft = wrap(async (req, res) => { await svc.discardDraft(await actorOf(req)); res.json({ ok: true }); });

export const preview = wrap(async (req, res) => {
  const name = typeof req.query.file === 'string' ? req.query.file : undefined;
  res.json(await svc.previewDraft(name));
});

export const publish = wrap(async (req, res) => {
  const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
  res.json(await svc.publishDraft(await actorOf(req), note));
});

export const regenerate = wrap(async (req, res) => {
  const result = await svc.regenerate('manual', await actorOf(req));
  res.status(result.ok ? 200 : 422).json(result);
});

export const revisions = wrap(async (_req, res) => { res.json({ revisions: await svc.listRevisions() }); });
export const revision = wrap(async (req, res) => {
  const v = Number(req.params.version);
  if (!Number.isInteger(v) || v < 1) { res.status(400).json({ message: 'Invalid version' }); return; }
  res.json(await svc.getRevision(v));
});
export const rollback = wrap(async (req, res) => {
  const v = Number(req.params.version);
  if (!Number.isInteger(v) || v < 1) { res.status(400).json({ message: 'Invalid version' }); return; }
  res.json(await svc.rollbackTo(v, await actorOf(req), typeof req.body?.note === 'string' ? req.body.note : undefined));
});

export const audit = wrap(async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const skip = Math.max(0, Number(req.query.skip) || 0);
  res.json(await svc.listAudit(limit, skip));
});
