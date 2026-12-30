import mongoose from "mongoose";
import crypto from "crypto";
export function fail(
  status: number,
  code: string,
  message: string,
  details?: any,
): never {
  throw Object.assign(new Error(message), { status, code, details });
}
export function oid(v: any) {
  if (!/^[a-f\d]{24}$/i.test(String(v || "")))
    fail(400, "VALIDATION_ERROR", "Invalid record identifier.");
  return new mongoose.Types.ObjectId(String(v));
}
export function text(v: any, max: number, required = false) {
  if (v === undefined || v === null) v = "";
  if (typeof v !== "string") fail(400, "VALIDATION_ERROR", "Expected text.");
  v = v.trim();
  if (v.length > max || (required && !v))
    fail(
      400,
      "VALIDATION_ERROR",
      `Text must be ${required ? "1" : "0"}–${max} characters.`,
    );
  return v as string;
}
export function only(body: any, keys: string[]) {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some((k) => !keys.includes(k))
  )
    fail(400, "VALIDATION_ERROR", "Unknown or invalid request fields.");
}
export function https(v: any) {
  const value = text(v, 2048);
  if (!value) return "";
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" || u.username || u.password) throw Error();
    return u.href;
  } catch {
    fail(
      400,
      "VALIDATION_ERROR",
      "Use an HTTPS URL without embedded credentials.",
    );
  }
}
export const categories = [
  "Logo",
  "Guidelines",
  "BrandBook",
  "Font",
  "VisualReference",
  "Template",
  "Other",
];
export const variations = [
  "Primary",
  "Secondary",
  "Monochrome",
  "LightBackground",
  "DarkBackground",
  "Icon",
  "Other",
];
export const metadataKeys = [
  "title",
  "category",
  "variation",
  "customVariation",
  "description",
  "tags",
  "licenseNotes",
  "sourceUrl",
];
function array(v: any, max: number) {
  if (!Array.isArray(v) || v.length > max)
    fail(400, "VALIDATION_ERROR", `Use an array of at most ${max} entries.`);
  return v;
}
export function metadata(body: any) {
  const category = text(body.category, 40, true);
  if (!categories.includes(category))
    fail(400, "VALIDATION_ERROR", "Invalid category.");
  const variation = category === "Logo" ? text(body.variation, 40, true) : "";
  if (category === "Logo" && !variations.includes(variation))
    fail(400, "VALIDATION_ERROR", "Invalid logo variation.");
  const customVariation =
    variation === "Other" ? text(body.customVariation, 80, true) : "";
  const tags = [
    ...new Set(array(body.tags || [], 20).map((v) => text(v, 40, true))),
  ];
  return {
    title: text(body.title, 160, true),
    category,
    variation,
    customVariation,
    description: text(body.description, 2000),
    tags,
    licenseNotes: text(body.licenseNotes, 2000),
    sourceUrl: https(body.sourceUrl),
  };
}
export const profileKeys = [
  "brandName",
  "description",
  "usageNotes",
  "colors",
  "fonts",
  "referenceLinks",
  "primaryLogoAssetId",
];
export function profile(body: any) {
  const entry = (v: any, keys: string[]) => {
    only(v, ["id", ...keys]);
    return text(v.id, 80, true);
  };
  const colors = array(body.colors || [], 30).map((c: any) => {
    const id = entry(c, ["name", "role", "hex", "note"]);
    const hex = text(c.hex, 7, true).toUpperCase();
    if (!/^#[A-F\d]{6}$/.test(hex))
      fail(
        400,
        "VALIDATION_ERROR",
        "Use a six-digit HEX color such as #D4AF37.",
      );
    return {
      id,
      name: text(c.name, 80, true),
      role: text(c.role, 40),
      hex,
      note: text(c.note, 500),
    };
  });
  const fonts = array(body.fonts || [], 20).map((f: any) => ({
    id: entry(f, [
      "family",
      "role",
      "weights",
      "fallbacks",
      "usageNotes",
      "licenseNotes",
      "sourceUrl",
      "assetId",
    ]),
    family: text(f.family, 120, true),
    role: text(f.role, 40),
    weights: text(f.weights, 200),
    fallbacks: text(f.fallbacks, 300),
    usageNotes: text(f.usageNotes, 1000),
    licenseNotes: text(f.licenseNotes, 2000),
    sourceUrl: https(f.sourceUrl),
    assetId: f.assetId ? String(oid(f.assetId)) : null,
  }));
  const referenceLinks = array(body.referenceLinks || [], 30).map((l: any) => ({
    id: entry(l, ["title", "url", "note"]),
    title: text(l.title, 160, true),
    url:
      https(l.url) ||
      fail(400, "VALIDATION_ERROR", "A reference URL is required."),
    note: text(l.note, 1000),
  }));
  for (const list of [colors, fonts, referenceLinks])
    if (new Set(list.map((x: any) => x.id)).size !== list.length)
      fail(400, "VALIDATION_ERROR", "Entry IDs must be unique.");
  return {
    brandName: text(body.brandName, 120, true),
    description: text(body.description, 2000),
    usageNotes: text(body.usageNotes, 10000),
    colors,
    fonts,
    referenceLinks,
    primaryLogoAssetId: body.primaryLogoAssetId
      ? oid(body.primaryLogoAssetId)
      : null,
  };
}
export const fileTypes: Record<string, string[]> = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/webp": ["webp"],
  "image/svg+xml": ["svg"],
  "application/pdf": ["pdf"],
  "font/ttf": ["ttf"],
  "font/otf": ["otf"],
  "font/woff": ["woff"],
  "font/woff2": ["woff2"],
  "application/zip": ["zip"],
  "application/x-zip-compressed": ["zip"],
};
export function filePolicy(name: any, mime: any, size: any, category?: string) {
  name = text(name, 200, true);
  mime = text(mime, 150, true);
  if (/[\x00-\x1f\x7f/\\]/.test(name))
    fail(400, "VALIDATION_ERROR", "Use a safe file basename.");
  const ext = name.split(".").pop()?.toLowerCase() || "";
  if (!fileTypes[mime]?.includes(ext))
    fail(
      400,
      "VALIDATION_ERROR",
      "Unsupported file extension or content type.",
    );
  if (!Number.isSafeInteger(size) || size <= 0)
    fail(400, "VALIDATION_ERROR", "File size must be a positive integer.");
  if (size > (ext === "zip" ? 50 : 25) * 1024 * 1024)
    fail(413, "FILE_TOO_LARGE", "File exceeds the allowed size.");
  if (category === "Logo" && !mime.startsWith("image/"))
    fail(400, "VALIDATION_ERROR", "Logos require an image file.");
  if (
    ["Guidelines", "BrandBook"].includes(category || "") &&
    mime !== "application/pdf"
  )
    fail(
      400,
      "VALIDATION_ERROR",
      "Guidelines and brand books require PDF files.",
    );
  if (category === "Font" && !mime.startsWith("font/") && ext !== "zip")
    fail(400, "VALIDATION_ERROR", "Font assets require a font file or ZIP.");
  if (
    category === "VisualReference" &&
    !mime.startsWith("image/") &&
    mime !== "application/pdf"
  )
    fail(400, "VALIDATION_ERROR", "References require an image or PDF.");
  return { name, mime, size };
}
export function checkHeader(mime: string, b: Buffer) {
  const s = b
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trimStart();
  const ascii = b.toString("ascii");
  const valid =
    mime === "image/png"
      ? b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : mime === "image/jpeg"
        ? b[0] === 255 && b[1] === 216 && b[2] === 255
        : mime === "image/webp"
          ? ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP"
          : mime === "application/pdf"
            ? s.startsWith("%PDF-")
            : mime === "image/svg+xml"
              ? /^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)?<svg[\s>]/i.test(s)
              : mime === "font/ttf"
                ? b.subarray(0, 4).equals(Buffer.from([0, 1, 0, 0]))
                : mime === "font/otf"
                  ? ascii.startsWith("OTTO")
                  : mime === "font/woff"
                    ? ascii.startsWith("wOFF")
                    : mime === "font/woff2"
                      ? ascii.startsWith("wOF2")
                      : b[0] === 80 &&
                        b[1] === 75 &&
                        [3, 5, 7].includes(b[2]) &&
                        [4, 6, 8].includes(b[3]);
  if (!valid)
    fail(
      400,
      "FILE_MISMATCH",
      "Stored bytes do not match the selected file type.",
    );
}
export function pagination(q: any) {
  const page = Number(q.page || 1),
    limit = Number(q.limit || 20);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 100000 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    fail(400, "VALIDATION_ERROR", "Invalid pagination.");
  return { page, limit };
}
export function pattern(q: any) {
  return new RegExp(text(q, 120).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
}
function sorted(value: any): any {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sorted(value[key])]),
    );
  return value ?? null;
}
export function canonical(value: any): string {
  return JSON.stringify(sorted(value));
}
export function requestHash(v: any) {
  return crypto.createHash("sha256").update(canonical(v)).digest("hex");
}
