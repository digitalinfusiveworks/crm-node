import crypto from "crypto";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

export interface SignatureInput {
  role: string; // e.g. "Company" or "Client"
  name: string;
  email?: string;
  signedAt: Date;
  ip?: string;
  imageDataUrl: string; // data:image/png|jpeg;base64,...
}
export interface SigningMeta {
  title: string;
  documentNumber: string;
  versionNumber: number;
  clientName: string;
  originalSha256: string;
  productName: string;
}

const DATA_URL = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;
export const MAX_SIGNATURE_CHARS = 90_000;

export const sha256 = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");

/** Standard PDF fonts only cover Latin-1; anything else is shown as "?" (the signature image itself is unaffected). */
const safe = (s: unknown) => String(s ?? "").replace(/[^\x20-\x7E\xA0-\xFF]/g, "?");

export function isSignatureImage(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_SIGNATURE_CHARS && DATA_URL.test(value);
}

function wrap(text: string, font: any, size: number, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) > width && line) { out.push(line); line = word; }
    else line = next;
  }
  if (line) out.push(line);
  return out;
}

export interface StampOptions {
  /** In-progress preview: shows an "awaiting" badge and an empty slot for the missing signer. */
  preview?: boolean;
  pendingRole?: string;
}

const utcLong = (d: Date) => {
  const m = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())} ${m[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
};

/**
 * Returns the original PDF unchanged, plus ONE extra final page that carries the signature(s)
 * and an audit record (who, when, from which IP, and the SHA-256 fingerprint of the original file).
 */
export async function stampSignaturePage(original: Buffer, meta: SigningMeta, signatures: SignatureInput[], opts: StampOptions = {}): Promise<Buffer> {
  if (!signatures.length || signatures.length > 2) throw new Error("One or two signatures are supported.");
  let pdf: PDFDocument;
  try {
    pdf = await PDFDocument.load(original);
  } catch {
    const e: any = new Error("This PDF could not be opened for signing. It may be password-protected or damaged.");
    e.status = 400; e.code = "PDF_UNREADABLE";
    throw e;
  }
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const mono = await pdf.embedFont(StandardFonts.Courier);
  const PW = 595.28, PH = 841.89;
  const page = pdf.addPage([PW, PH]);
  const M = 44, W = PW - M * 2;
  const ink = rgb(0.1, 0.1, 0.16), muted = rgb(0.43, 0.43, 0.52), line = rgb(0.86, 0.86, 0.91);
  const brand = rgb(0.43, 0.22, 0.85), soft = rgb(0.965, 0.955, 1), white = rgb(1, 1, 1);
  const green = rgb(0.09, 0.55, 0.3), amber = rgb(0.72, 0.45, 0.03);
  const waiting = !!opts.preview || (signatures.length === 1 && !!opts.pendingRole);

  // Header band
  page.drawRectangle({ x: 0, y: PH - 96, width: PW, height: 96, color: brand });
  page.drawText("CERTIFICATE OF ELECTRONIC SIGNATURE", { x: M, y: PH - 40, size: 9.5, font: bold, color: rgb(0.85, 0.8, 1) });
  page.drawText("Electronic signature record", { x: M, y: PH - 68, size: 22, font: bold, color: white });
  const badge = waiting ? "AWAITING SIGNATURE" : "SIGNED";
  const bw = bold.widthOfTextAtSize(badge, 9) + 22;
  page.drawRectangle({ x: PW - M - bw, y: PH - 62, width: bw, height: 22, color: white, borderColor: white });
  page.drawText(badge, { x: PW - M - bw + 11, y: PH - 55, size: 9, font: bold, color: waiting ? amber : green });

  // Document details card
  let y = PH - 96 - 28;
  const cardH = 84;
  page.drawRectangle({ x: M, y: y - cardH, width: W, height: cardH, color: soft, borderColor: line, borderWidth: 0.8 });
  const cols: [string, string, number, number][] = [
    ["DOCUMENT", meta.title, M + 16, y - 24],
    ["REFERENCE", `${meta.documentNumber}  (version ${meta.versionNumber})`, M + W / 2 + 8, y - 24],
    ["CLIENT", meta.clientName, M + 16, y - 58],
    ["STATUS", waiting ? "In progress" : "Fully signed", M + W / 2 + 8, y - 58],
  ];
  for (const [k, v, x, yy] of cols) {
    page.drawText(k, { x, y: yy, size: 7.5, font: bold, color: muted });
    page.drawText(safe(v).slice(0, 44), { x, y: yy - 14, size: 11.5, font: bold, color: ink });
  }
  y -= cardH + 30;

  const slot = async (role: string, s: SignatureInput | null) => {
    const h = 128;
    page.drawText(safe(role).toUpperCase(), { x: M, y, size: 9, font: bold, color: brand });
    page.drawText(s ? "Signed" : "Waiting for signature", { x: M + W - bold.widthOfTextAtSize(s ? "Signed" : "Waiting for signature", 9), y, size: 9, font: bold, color: s ? green : amber });
    y -= 10;
    page.drawRectangle({ x: M, y: y - h, width: W, height: h, color: white, borderColor: s ? line : rgb(0.85, 0.7, 0.4), borderWidth: 1, ...(s ? {} : { borderDashArray: [4, 3] }) });
    if (!s) {
      page.drawText("This signature has not been added yet.", { x: M + 18, y: y - h / 2 - 3, size: 10.5, font, color: muted });
      y -= h + 26;
      return;
    }
    const m = s.imageDataUrl.match(DATA_URL);
    if (!m) throw new Error("Invalid signature image.");
    const bytes = Buffer.from(m[2], "base64");
    const img = m[1] === "png" ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
    const maxW = 220, maxH = 72;
    const sc = Math.min(maxW / img.width, maxH / img.height, 1);
    const w = img.width * sc, ih = img.height * sc;
    page.drawImage(img, { x: M + 20, y: y - 22 - ih, width: w, height: ih });
    page.drawLine({ start: { x: M + 20, y: y - 100 }, end: { x: M + 20 + 240, y: y - 100 }, thickness: 0.8, color: muted });
    page.drawText("Signature", { x: M + 20, y: y - 114, size: 7.5, font, color: muted });
    page.drawLine({ start: { x: M + 290, y: y - 18 }, end: { x: M + 290, y: y - h + 18 }, thickness: 0.6, color: line });
    const dx = M + 308;
    page.drawText(safe(s.name).slice(0, 36), { x: dx, y: y - 36, size: 13, font: bold, color: ink });
    if (s.email) page.drawText(safe(s.email).slice(0, 44), { x: dx, y: y - 52, size: 9.5, font, color: muted });
    page.drawText("SIGNED ON", { x: dx, y: y - 76, size: 7, font: bold, color: muted });
    page.drawText(utcLong(s.signedAt), { x: dx, y: y - 89, size: 10, font: bold, color: ink });
    if (s.ip) {
      page.drawText("IP ADDRESS", { x: dx, y: y - 106, size: 7, font: bold, color: muted });
      page.drawText(safe(s.ip).slice(0, 40), { x: dx + 60, y: y - 106, size: 8.5, font: mono, color: ink });
    }
    y -= h + 26;
  };
  for (const s of signatures) await slot(s.role, s);
  if (waiting && signatures.length === 1 && opts.pendingRole) await slot(opts.pendingRole, null);

  // Fingerprint
  page.drawText("DOCUMENT FINGERPRINT", { x: M, y, size: 8.5, font: bold, color: muted });
  page.drawText("SHA-256 of the original file", { x: M + 118, y, size: 8.5, font, color: muted });
  y -= 10;
  page.drawRectangle({ x: M, y: y - 34, width: W, height: 34, color: rgb(0.975, 0.975, 0.985), borderColor: line, borderWidth: 0.8 });
  page.drawText(meta.originalSha256.slice(0, 32), { x: M + 14, y: y - 15, size: 9, font: mono, color: ink });
  page.drawText(meta.originalSha256.slice(32), { x: M + 14, y: y - 27, size: 9, font: mono, color: ink });
  y -= 56;
  const note = `The pages before this one are the unchanged original document. This page was added when the document was signed electronically in ${meta.productName}. It records who signed, when, and the fingerprint above, so any later change to the original can be detected.`;
  for (const l of wrap(safe(note), font, 9, W)) { page.drawText(l, { x: M, y, size: 9, font, color: muted }); y -= 12.5; }

  // Footer
  page.drawLine({ start: { x: M, y: 44 }, end: { x: M + W, y: 44 }, thickness: 0.6, color: line });
  page.drawText(`${safe(meta.productName)} · Electronic signature record`, { x: M, y: 30, size: 8, font, color: muted });
  const pn = `Page ${pdf.getPageCount()} of ${pdf.getPageCount()}`;
  page.drawText(pn, { x: M + W - font.widthOfTextAtSize(pn, 8), y: 30, size: 8, font, color: muted });

  pdf.setProducer(meta.productName);
  return Buffer.from(await pdf.save());
}
