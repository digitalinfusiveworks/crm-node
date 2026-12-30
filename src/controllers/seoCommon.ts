import { Request, Response } from 'express';
import mongoose from 'mongoose';

/** Run a handler; any unexpected error becomes a clean 500 (and is logged), never a hung request. */
export function handle(name: string, fn: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response): Promise<void> => {
    try { await fn(req, res); }
    catch (err: any) {
      console.error(`[seo/${name}]`, err);
      if (!res.headersSent) res.status(500).json({ message: 'Server error' });
    }
  };
}

export const isId = (v: unknown): v is string => typeof v === 'string' && mongoose.Types.ObjectId.isValid(v) && /^[a-f\d]{24}$/i.test(v);

export function badRequest(res: Response, message: string, code?: string): void { res.status(400).json(code ? { message, code } : { message }); }
export function notFound(res: Response, what = 'Not found'): void { res.status(404).json({ message: what }); }
export function forbidden(res: Response, message = "You don't have permission to do that."): void { res.status(403).json({ message, code: 'ADMIN_PERMISSION_DENIED' }); }

export const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
export const toDate = (v: unknown): Date | undefined | null => {
  if (v === null || v === '') return null;
  if (typeof v !== 'string') return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
};
