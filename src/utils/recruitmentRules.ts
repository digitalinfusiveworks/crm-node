import mongoose from "mongoose";
export const DEFAULT_STAGES = [
  "APPLIED",
  "SCREENING",
  "SHORTLISTED",
  "INTERVIEW_1",
  "INTERVIEW_2",
  "FINAL_INTERVIEW",
  "SELECTED",
  "OFFER",
  "OFFER_ACCEPTED",
  "HIRED",
];
export const JOB_STATES: Record<string, string[]> = {
  DRAFT: ["OPEN"],
  OPEN: ["ON_HOLD", "CLOSED"],
  ON_HOLD: ["OPEN", "CLOSED"],
  CLOSED: ["OPEN"],
};
export const OFFER_STATES: Record<string, string[]> = {
  DRAFT: ["PENDING_APPROVAL", "WITHDRAWN"],
  PENDING_APPROVAL: ["APPROVED", "REJECTED", "WITHDRAWN"],
  APPROVED: ["SENT", "WITHDRAWN"],
  SENT: ["ACCEPTED", "REJECTED", "WITHDRAWN"],
  VIEWED: ["ACCEPTED", "REJECTED", "WITHDRAWN"],
  ACCEPTED: [],
  REJECTED: [],
  EXPIRED: [],
  WITHDRAWN: [],
};
export function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { status });
}
export function oid(v: any) {
  if (!mongoose.isValidObjectId(v)) fail(400, "Invalid identifier.");
  return new mongoose.Types.ObjectId(String(v));
}
export function text(v: any, max = 200, required = false): string {
  if (v == null) v = "";
  if (typeof v !== "string" || v.trim().length > max || (required && !v.trim()))
    fail(
      400,
      `Enter ${required ? "required " : ""}text up to ${max} characters.`,
    );
  return v.trim();
}
export function email(v: any) {
  const s = text(v, 320, true).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) fail(400, "Enter a valid email.");
  return s;
}
export function number(v: any, min = 0, max = 1e10) {
  const n = Number(v);
  if (v === "" || v == null || !Number.isFinite(n) || n < min || n > max)
    fail(400, `Enter a number from ${min} to ${max}.`);
  return n;
}
export function date(v: any, required = false) {
  if (!v && !required) return null;
  const d = new Date(v);
  if (!v || Number.isNaN(+d)) fail(400, "Enter a valid date.");
  return d;
}
export function list(v: any, max = 50): string[] {
  if (!Array.isArray(v) || v.length > max)
    fail(400, `Use at most ${max} entries.`);
  return [...new Set(v.map((x) => text(x, 200, true)))];
}
export function transition(
  map: Record<string, string[]>,
  from: string,
  to: string,
) {
  if (!map[from]?.includes(to)) fail(409, `Cannot change ${from} to ${to}.`);
}
export function revision(doc: any, value: any) {
  if (!Number.isInteger(value) || value !== doc.__v)
    fail(409, "This record changed. Refresh before saving.");
}
export function escapeRegex(v: string) {
  return v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
export function escapeHtml(v: string) {
  return v.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
}
export function overlap(
  start: Date,
  end: Date,
  otherStart: Date,
  otherEnd: Date,
) {
  return start < otherEnd && end > otherStart;
}
export function csvCell(v: any) {
  let s = String(v ?? "");
  if (/^[\s]*[=+\-@]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

export function documentFile(mime: string, size: number, name: string) {
  if (/[\\/\x00-\x1f\x7f]/.test(name))
    fail(400, "Use a filename without paths or control characters.");
  const formats: Record<string, string> = {
    pdf: "application/pdf",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  };
  const ext = name.split(".").pop()?.toLowerCase();
  if (!ext || formats[ext] !== mime)
    fail(415, "Upload PDF, DOC or DOCX with a matching filename.");
  number(size, 1, 20 * 1024 * 1024);
}
export function fileHeader(mime: string, bytes: Buffer) {
  const ok =
    mime === "application/pdf"
      ? bytes.subarray(0, 1024).includes(Buffer.from("%PDF-"))
      : mime === "application/msword"
        ? bytes
            .subarray(0, 8)
            .equals(Buffer.from([208, 207, 17, 224, 161, 177, 26, 225]))
        : mime ===
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          ? bytes[0] === 80 &&
            bytes[1] === 75 &&
            bytes[2] === 3 &&
            bytes[3] === 4
          : false;
  if (!ok)
    fail(415, "The document contents do not match the declared file type.");
}
