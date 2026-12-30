import { fromZonedTime } from "date-fns-tz";
export class DocumentError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public fieldErrors?: Record<string, string>,
  ) {
    super(message);
  }
}
export const fail = (status: number, code: string, message: string): never => {
  throw new DocumentError(status, code, message);
};
export const categories = [
  "Proposal",
  "Contract",
  "SOW",
  "NDA",
  "ServiceAgreement",
];
export const mimeTypes = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
];
export function text(
  value: unknown,
  field: string,
  max: number,
  required = false,
): string {
  if (value != null && typeof value !== "string")
    throw new DocumentError(400, "VALIDATION_ERROR", `Invalid ${field}`, {
      [field]: "Must be text.",
    });
  const v = String(value ?? "").trim();
  if ((required && !v) || v.length > max)
    throw new DocumentError(400, "VALIDATION_ERROR", `Invalid ${field}`, {
      [field]: required
        ? `Required; maximum ${max} characters.`
        : `Maximum ${max} characters.`,
    });
  return v;
}
export function zone(value: unknown): string {
  const v = text(value || "Asia/Kolkata", "timezone", 100, true);
  try {
    new Intl.DateTimeFormat("en", { timeZone: v }).format();
  } catch {
    fail(400, "VALIDATION_ERROR", "Invalid IANA timezone.");
  }
  return v;
}
export function dateOnly(value: unknown, field: string): string {
  if (!value) return "";
  const v = text(value, field, 10);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(v) ||
    Number.isNaN(Date.parse(v)) ||
    new Date(v).toISOString().slice(0, 10) !== v
  )
    fail(400, "VALIDATION_ERROR", `${field} must be a real YYYY-MM-DD date.`);
  return v;
}
export function dates(start: unknown, end: unknown, timezone: unknown) {
  const startDate = dateOnly(start, "startDate"),
    endDate = dateOnly(end, "endDate"),
    tz = zone(timezone);
  if (startDate && endDate && endDate < startDate)
    throw new DocumentError(400, "VALIDATION_ERROR", "Invalid date range.", {
      endDate: "End date must be on or after start date.",
    });
  const next = endDate
    ? new Date(Date.parse(endDate) + 86400000).toISOString().slice(0, 10)
    : "";
  return {
    startDate,
    endDate,
    timezone: tz,
    expiresAt: next ? fromZonedTime(`${next}T00:00:00`, tz) : null,
  };
}
export function visibleStatus(v: any, now = new Date()): string {
  if (v.quotationSnapshot) {
    const q = v.quotationSnapshot;
    if (
      q.status === "Expired" ||
      (!["Draft", "Cancelled", "Rejected"].includes(q.status) &&
        q.validUntil &&
        new Date(q.validUntil) < now)
    )
      return "Expired";
    if (
      q.signature?.status === "Signed" &&
      q.signature.versionNumber === v.quotationVersion
    )
      return "Signed";
    return ["Sent", "Viewed", "Accepted"].includes(q.status)
      ? "Sent"
      : q.status;
  }
  return v.executionStatus !== "Draft" &&
    v.expiresAt &&
    new Date(v.expiresAt) <= now
    ? "Expired"
    : v.executionStatus;
}
export function editable(v: any) {
  if (v.executionStatus !== "Draft" || v.lockedAt)
    fail(409, "VERSION_LOCKED", "This version is frozen. Create a revision.");
}
export function pastTimestamp(value: unknown, field: string) {
  const d = new Date(String(value || ""));
  if (Number.isNaN(+d) || d > new Date())
    fail(
      400,
      "VALIDATION_ERROR",
      `${field} must be a valid timestamp, not in the future.`,
    );
  return d;
}
export function reminderDates(
  endDate: string,
  timezone: string,
  localTime: string,
  leadDays: number[],
  now = new Date(),
) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(localTime))
    fail(400, "VALIDATION_ERROR", "Invalid reminder time.");
  zone(timezone);
  dateOnly(endDate, "endDate");
  if (
    !endDate ||
    !Array.isArray(leadDays) ||
    !leadDays.length ||
    leadDays.length > 10 ||
    new Set(leadDays).size !== leadDays.length ||
    leadDays.some((n) => !Number.isInteger(n) || n < 0 || n > 365)
  )
    fail(
      400,
      "VALIDATION_ERROR",
      "Choose 1–10 unique lead days between 0 and 365.",
    );
  return leadDays.map((n) => {
    const day = new Date(Date.parse(endDate) - n * 86400000)
      .toISOString()
      .slice(0, 10);
    const dueAt = fromZonedTime(`${day}T${localTime}:00`, timezone);
    return { leadDays: n, dueAt, status: dueAt <= now ? "skipped" : "pending" };
  });
}
export function validateFile(mime: string, size: number, fileName?: string) {
  if (!mimeTypes.includes(mime))
    fail(
      415,
      "UNSUPPORTED_FILE_TYPE",
      "Use PDF, DOC or DOCX only.",
    );
  if (fileName !== undefined) {
    const extension = fileName.split(".").pop()?.toLowerCase();
    const expectedMime: Record<string, string> = {
      pdf: mimeTypes[0], doc: mimeTypes[1], docx: mimeTypes[2],
    };
    if (!extension || expectedMime[extension] !== mime)
      fail(415, "UNSUPPORTED_FILE_TYPE", "Use a PDF, DOC or DOCX filename matching the file type.");
  }
  if (!Number.isFinite(size) || size <= 0 || size > 20 * 1024 * 1024)
    fail(413, "FILE_TOO_LARGE", "File must be between 1 byte and 20 MiB.");
}
export function checkMagic(mime: string, b: Buffer) {
  const ok =
    mime === "application/pdf"
      ? b.subarray(0, 1024).includes(Buffer.from("%PDF-"))
      : mime === "application/msword"
        ? b.subarray(0, 8).equals(Buffer.from([208, 207, 17, 224, 161, 177, 26, 225]))
        : mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          ? b[0] === 80 && b[1] === 75 && b[2] === 3 && b[3] === 4
          : false;
  if (!ok)
    fail(
      415,
      "UNSUPPORTED_FILE_TYPE",
      "The file header does not match its declared type.",
    );
}
export function pageQuery(q: any) {
  const page = Number(q.page || 1),
    pageSize = Number(q.pageSize || 20);
  if (
    !Number.isInteger(page) ||
    page < 1 ||
    page > 100000 ||
    ![20, 50, 100].includes(pageSize)
  )
    fail(400, "VALIDATION_ERROR", "Invalid pagination.");
  return { page, pageSize };
}
