/**
 * Country and state of a billing address → what the tax split needs (F07 / F08). Pure, no DB.
 *
 *   country   an ISO code (or a name we recognise) is stored as the ISO code; anything else is refused.
 *   state     for an Indian buyer: the GST state code comes from the GSTIN, else from the state NAME, and is
 *             recalculated on EVERY save — an old code is never kept after the state changes.
 */
import { normaliseCountry } from './countries';
import { codeForName, nameForCode, STATE_CODE_RE } from './gstStates';

export interface BuyerGeoInput {
  country?: string;
  state?: string;
  stateCode?: string;
  gstin?: string;
}

export type BuyerGeoResult =
  | { ok: true; country?: string; state?: string; stateCode?: string }
  | { ok: false; code: 'INVALID_COUNTRY' | 'INVALID_STATE' | 'INVALID_STATE_CODE' | 'GSTIN_STATE_MISMATCH'; message: string };

/** `touched` says which of the fields the request actually sent; an untouched, already-stored value is only re-derived, never refused. */
export function resolveBuyerGeo(next: BuyerGeoInput, gstinStateCode: string | null, touched: { country: boolean; state: boolean; stateCode: boolean }): BuyerGeoResult {
  let country = next.country;
  if (country) {
    const c = normaliseCountry(country);
    if (!c) {
      // A stored legacy value that was not touched is migrated (scripts/migrate-billing-faults.ts), not refused here.
      if (touched.country) return { ok: false, code: 'INVALID_COUNTRY', message: 'Choose your country from the list' };
    } else country = c.code;
  }
  if (country !== 'IN') {
    // Outside India there is no GST state: never keep a stale code.
    return { ok: true, country, state: next.state, stateCode: undefined };
  }

  let state = next.state;
  let stateCode: string | undefined;
  if (gstinStateCode) {
    stateCode = gstinStateCode;
    const named = state ? codeForName(state) : undefined;
    if (state && touched.state && named && named !== gstinStateCode) {
      return { ok: false, code: 'GSTIN_STATE_MISMATCH', message: `GSTIN is registered in ${nameForCode(gstinStateCode)} (${gstinStateCode}), but the state is ${state}` };
    }
    if (touched.stateCode && next.stateCode && next.stateCode.padStart(2, '0') !== gstinStateCode) {
      return { ok: false, code: 'GSTIN_STATE_MISMATCH', message: `GSTIN is registered in state ${gstinStateCode}, but stateCode is ${next.stateCode}` };
    }
    state = nameForCode(gstinStateCode) || state;
  } else if (state) {
    stateCode = codeForName(state);
    if (!stateCode) {
      if (touched.state) return { ok: false, code: 'INVALID_STATE', message: 'Choose your state from the list' };
      // Untouched legacy free text: no code can be derived — left for the migration's manual-review list.
    } else state = nameForCode(stateCode);
  } else if (next.stateCode) {
    const c = String(next.stateCode).trim().padStart(2, '0');
    if (!STATE_CODE_RE.test(c)) {
      if (touched.stateCode) return { ok: false, code: 'INVALID_STATE_CODE', message: 'stateCode must be the 2-digit GST state code' };
    } else { stateCode = c; state = nameForCode(c); }
  }
  return { ok: true, country, state, stateCode };
}
