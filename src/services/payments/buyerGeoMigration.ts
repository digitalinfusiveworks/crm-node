/**
 * F07 / F08: bring stored buyer billing details in line with the new rules.
 *   country    → the ISO code (what the dropdown submits); values that can't be mapped are LISTED for manual review and left alone.
 *   stateCode  → for Indian buyers, from the GSTIN, else the state name; never left from an old state.
 * Already-issued invoices are never touched. Idempotent. Dry run first, on a copy of the data.
 */
import User from '../../models/User';
import { gstinStateCode } from './tax';
import { resolveBuyerGeo } from '../../utils/buyerGeo';

export async function migrateBuyerGeo({ dryRun }: { dryRun?: boolean } = {}): Promise<string[]> {
  const log: string[] = [];
  const owners = await User.find({ $or: [{ 'billingDetails.country': { $exists: true } }, { 'billingDetails.state': { $exists: true } }, { 'billingDetails.gstin': { $exists: true } }] }).select('billingDetails');
  for (const o of owners) {
    const bd: any = o.billingDetails || {};
    const next = { country: bd.country, state: bd.state, stateCode: bd.stateCode, gstin: bd.gstin };
    const geo = resolveBuyerGeo(next, bd.gstin ? gstinStateCode(bd.gstin) : null, { country: false, state: false, stateCode: false });
    if (!geo.ok) { log.push(`REVIEW ${o._id}: ${geo.message} (country "${bd.country}", state "${bd.state}")`); continue; }
    // An untouched value that can't be mapped stays as it is, and is reported.
    if (bd.country && geo.country && geo.country === bd.country && geo.country !== 'IN' && geo.country.length !== 2) log.push(`REVIEW ${o._id}: country "${bd.country}" is not a known country`);
    if (geo.country === 'IN' && !geo.stateCode) log.push(`REVIEW ${o._id}: Indian buyer with no usable state ("${bd.state ?? ''}") and no GSTIN — invoices will charge IGST until fixed`);
    const changed = geo.country !== bd.country || geo.state !== bd.state || geo.stateCode !== bd.stateCode;
    if (!changed) continue;
    log.push(`F07/F08 ${o._id}: country ${bd.country ?? '-'} → ${geo.country ?? '-'}, state ${bd.state ?? '-'} → ${geo.state ?? '-'}, code ${bd.stateCode ?? '-'} → ${geo.stateCode ?? '-'}`);
    if (dryRun) continue;
    const $set: Record<string, unknown> = { 'billingDetails.country': geo.country, 'billingDetails.state': geo.state };
    if (geo.stateCode) $set['billingDetails.stateCode'] = geo.stateCode;
    await User.updateOne({ _id: o._id }, geo.stateCode ? { $set } : { $set, $unset: { 'billingDetails.stateCode': 1 } });
  }
  return log;
}
