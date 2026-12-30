/**
 * GST state / UT codes, shared by seller-profile validation, buyer billing details and the tax split (F08).
 * The 2-digit code is what decides CGST+SGST (same state as the seller) or IGST (another state).
 * Mirrored in crm-front `src/utils/gstStates.js` — keep the two lists identical.
 */

// 01–38, plus 97 (other territory) and 99 (centre jurisdiction).
export const STATE_NAMES: Record<string, string> = {
  '01': 'Jammu & Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana',
  '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh',
  '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal',
  '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat', '26': 'Dadra & Nagar Haveli and Daman & Diu',
  '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman & Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory', '99': 'Centre Jurisdiction',
};

export const STATE_CODE_RE = /^(0[1-9]|[12]\d|3[0-8]|97|99)$/;

/** Other spellings people use for a state, by GST code. */
const ALIASES: Record<string, string[]> = {
  '01': ['jammu and kashmir', 'j&k', 'jammu kashmir'],
  '05': ['uttaranchal'],
  '07': ['nct of delhi', 'new delhi', 'delhi ncr', 'national capital territory of delhi'],
  '21': ['orissa'],
  '26': ['dadra and nagar haveli and daman and diu', 'dadra and nagar haveli', 'daman and diu', 'dadra & nagar haveli', 'daman & diu', 'dnh and dd'],
  '34': ['pondicherry', 'puducherry'],
  '35': ['andaman and nicobar islands', 'andaman and nicobar', 'andaman & nicobar'],
  '29': ['bengaluru', 'bangalore'],
};

const key = (s: string) => s.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

/** The 2-digit GST code for a state NAME (any usual spelling), or undefined if it isn't a known state. */
export function codeForName(name: string | null | undefined): string | undefined {
  if (!name) return undefined;
  const k = key(String(name));
  if (!k) return undefined;
  for (const [code, label] of Object.entries(STATE_NAMES)) {
    if (key(label) === k) return code;
  }
  for (const [code, list] of Object.entries(ALIASES)) {
    if (list.some((a) => key(a) === k)) return code;
  }
  return undefined;
}

/** The canonical name for a state code, or undefined. */
export function nameForCode(code: string | null | undefined): string | undefined {
  const c = String(code ?? '').trim().padStart(2, '0');
  return STATE_CODE_RE.test(c) ? STATE_NAMES[c] : undefined;
}
