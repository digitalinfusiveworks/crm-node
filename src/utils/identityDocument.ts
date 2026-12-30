// ─── Format validation ───────────────────────────────────────────────────────
// PAN: 5 letters, 4 digits, 1 letter (e.g. ABCDE1234F)
const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
// Aadhaar: 12 digits
const AADHAAR_REGEX = /^\d{12}$/;

export function validatePan(value: string): string | null {
  const v = String(value || '').trim().toUpperCase();
  if (!PAN_REGEX.test(v)) return 'PAN must be in the format ABCDE1234F (5 letters, 4 digits, 1 letter)';
  return null;
}

export function validateAadhaar(value: string): string | null {
  const v = String(value || '').replace(/\s+/g, '');
  if (!AADHAAR_REGEX.test(v)) return 'Aadhaar must be exactly 12 digits';
  return null;
}

// ─── Masking — used everywhere a document number is displayed, including the
// HR/Admin verification screens (spec section 13's own mockup shows PAN/
// Aadhaar masked, never in full) ────────────────────────────────────────────

/** ABCDE1234F -> XXXXX1234F (mask the 5 letters, keep the 4 digits + trailing letter) */
export function maskPan(pan: string): string {
  const v = String(pan || '').trim().toUpperCase();
  if (v.length !== 10) return 'X'.repeat(Math.max(0, v.length));
  return `XXXXX${v.slice(5, 9)}${v.slice(9)}`;
}

/** 123456789012 -> XXXX XXXX 9012 (mask the first 8 digits, keep the last 4, grouped) */
export function maskAadhaar(aadhaar: string): string {
  const v = String(aadhaar || '').replace(/\s+/g, '');
  if (v.length !== 12) return 'XXXX XXXX XXXX';
  return `XXXX XXXX ${v.slice(8)}`;
}

/** Generic fallback for DL/Passport numbers — keep only the last 4 characters visible. */
export function maskGeneric(value: string): string {
  const v = String(value || '').trim();
  if (v.length <= 4) return 'X'.repeat(v.length);
  return `${'X'.repeat(v.length - 4)}${v.slice(-4)}`;
}