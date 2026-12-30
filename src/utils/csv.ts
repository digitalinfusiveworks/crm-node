import { Response } from 'express';
import { istDateTimeParts } from './istDate';

/**
 * CSV writing. The small details here are the difference between a file that
 * opens correctly and a support ticket.
 */

/**
 * Cells starting with these characters are treated as formulas by Excel,
 * Google Sheets and LibreOffice. A task titled `=cmd|'/c calc'!A1` must not
 * execute when a colleague opens the export. This is a real, routinely
 * exploited vulnerability and it costs three lines to prevent.
 */
const FORMULA_TRIGGERS = ['=', '+', '-', '@', '\t', '\r'];

export function escapeCell(value: any, delimiter = ','): string {
  if (value === null || value === undefined) return '';

  let s = String(value);
  if (s === '') return '';

  if (FORMULA_TRIGGERS.includes(s[0])) s = `'${s}`;

  // RFC 4180: quote anything containing the delimiter, a quote, or a newline;
  // escape embedded quotes by doubling them.
  if (s.includes(delimiter) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    s = `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function csvRow(values: any[], delimiter = ','): string {
  return values.map((v) => escapeCell(v, delimiter)).join(delimiter) + '\r\n';
}

export interface CsvStreamOptions {
  filename: string;
  headers: string[];
  delimiter?: string;
}

/**
 * Start a streamed CSV response.
 *
 * The UTF-8 BOM matters: without it, Excel on Windows mangles every
 * non-ASCII character — names, the ₹ symbol, Devanagari. Streaming matters
 * too: building a 50,000-row file in memory first would spike the process.
 */
export function beginCsv(res: Response, opts: CsvStreamOptions): (row: any[]) => void {
  const delimiter = opts.delimiter || ',';

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${opts.filename.replace(/"/g, '')}"`);
  res.setHeader('Cache-Control', 'no-store');

  res.write('﻿');
  res.write(csvRow(opts.headers, delimiter));

  return (row: any[]) => { res.write(csvRow(row, delimiter)); };
}

/** ISO 8601 UTC, or a human format in the requested timezone. */
export function formatDate(value: any, format = 'YYYY-MM-DD HH:mm'): string {
  if (!value) return '';
  const d = new Date(value);
  if (isNaN(d.getTime())) return '';
  if (format === 'iso') return d.toISOString();
  // Always IST — the server's own time zone (UTC on most hosts) must not leak
  // into a file people read as local time.
  const p = istDateTimeParts(d);
  const date = `${p.year}-${p.month}-${p.day}`;
  if (format === 'YYYY-MM-DD') return date;
  return `${date} ${p.hour}:${p.minute}`;
}

/**
 * A date-only field (start / due dates are stored as UTC midnight of the
 * calendar day). Printed as the day itself — never with a clock time, which
 * would be meaningless ("2026-10-20 05:30").
 */
export function formatDateOnly(value: any, format = 'YYYY-MM-DD'): string {
  if (!value) return '';
  const d = new Date(value);
  if (isNaN(d.getTime())) return '';
  if (format === 'iso') return d.toISOString();
  return d.toISOString().slice(0, 10);
}

/** Multi-value cells join with "; " — never the delimiter itself. */
export function joinList(values: any[] | undefined | null): string {
  if (!Array.isArray(values) || !values.length) return '';
  return values.filter(Boolean).join('; ');
}

/**
 * Empty string for null, `0` only when the value is genuinely zero. A `0` in
 * an empty loggedHours column misleads every downstream sum.
 */
export function numberCell(value: any): string {
  if (value === null || value === undefined || value === '') return '';
  const n = Number(value);
  return Number.isFinite(n) ? String(n) : '';
}

export function timestampedFilename(prefix: string, ext = 'csv'): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${prefix}_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.${ext}`;
}

/** Over this, the answer is narrower filters (or an async job later), not a bigger stream. */
export const EXPORT_ROW_CAP = 50000;