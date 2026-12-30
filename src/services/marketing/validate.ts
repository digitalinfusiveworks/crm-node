import mongoose from 'mongoose';
import { invalid } from './errors';

/** Small, strict validators. Each throws VALIDATION_ERROR naming the field — controllers never hand-roll checks. */

export function isObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
export function body(req: { body?: unknown }): Record<string, any> {
  return isObject(req.body) ? req.body : {};
}

export function str(v: unknown, field: string, o: { min?: number; max?: number; required?: boolean; trim?: boolean } = {}): string {
  const required = o.required ?? true;
  if (v === undefined || v === null || v === '') {
    if (required) invalid(field, `${field} is required`);
    return '';
  }
  if (typeof v !== 'string') invalid(field, `${field} must be text`);
  const s = o.trim === false ? (v as string) : (v as string).trim();
  if (required && !s) invalid(field, `${field} is required`);
  if (o.min !== undefined && s.length < o.min) invalid(field, `${field} must be at least ${o.min} characters`);
  if (o.max !== undefined && s.length > o.max) invalid(field, `${field} must be at most ${o.max} characters`);
  return s;
}

export function optStr(v: unknown, field: string, max = 5000): string | undefined {
  if (v === undefined || v === null) return undefined;
  return str(v, field, { required: false, max });
}

export function oneOf<T extends string>(v: unknown, allowed: readonly T[], field: string, fallback?: T): T {
  if ((v === undefined || v === null || v === '') && fallback !== undefined) return fallback;
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    invalid(field, `${field} must be one of: ${allowed.join(', ')}`);
  }
  return v as T;
}

export function int(v: unknown, field: string, o: { min?: number; max?: number; fallback?: number } = {}): number {
  if ((v === undefined || v === null || v === '') && o.fallback !== undefined) return o.fallback;
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n)) invalid(field, `${field} must be a whole number`);
  const num = n as number;
  if (o.min !== undefined && num < o.min) invalid(field, `${field} must be at least ${o.min}`);
  if (o.max !== undefined && num > o.max) invalid(field, `${field} must be at most ${o.max}`);
  return num;
}

export function bool(v: unknown, field: string, fallback?: boolean): boolean {
  if (v === undefined || v === null || v === '') {
    if (fallback !== undefined) return fallback;
    invalid(field, `${field} is required`);
  }
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  return invalid(field, `${field} must be true or false`);
}

export function arr<T>(v: unknown, field: string, o: { max?: number; min?: number; required?: boolean } = {}): T[] {
  if (v === undefined || v === null) {
    if (o.required) invalid(field, `${field} is required`);
    return [];
  }
  if (!Array.isArray(v)) invalid(field, `${field} must be a list`);
  const a = v as T[];
  if (o.max !== undefined && a.length > o.max) invalid(field, `${field} may have at most ${o.max} items`);
  if (o.min !== undefined && a.length < o.min) invalid(field, `${field} needs at least ${o.min} item(s)`);
  return a;
}

export function strArr(v: unknown, field: string, o: { max?: number; itemMax?: number } = {}): string[] {
  return arr<unknown>(v, field, { max: o.max ?? 100 }).map((x, i) => str(x, `${field}[${i}]`, { max: o.itemMax ?? 100 }));
}

export function objectId(v: unknown, field: string): string {
  if (typeof v !== 'string' || !/^[a-f0-9]{24}$/i.test(v) || !mongoose.isValidObjectId(v)) invalid(field, `${field} is not a valid id`);
  return v as string;
}
export function optObjectId(v: unknown, field: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  return objectId(v, field);
}

export function date(v: unknown, field: string, required = true): Date | null {
  if (v === undefined || v === null || v === '') {
    if (required) invalid(field, `${field} is required`);
    return null;
  }
  const d = new Date(v as any);
  if (Number.isNaN(d.getTime())) invalid(field, `${field} is not a valid date`);
  return d;
}

/** Escape user text for use inside a Mongo $regex. */
export const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Strip control characters and cap length — for text we store or echo that came from a third party. */
export function cleanExternalText(v: unknown, max = 4000): string {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').slice(0, max);
}
