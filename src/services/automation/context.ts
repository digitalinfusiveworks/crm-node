import mongoose from 'mongoose';
import Lead from '../../models/Lead';
import Deal from '../../models/Deal';
import User from '../../models/User';
import TeamMember from '../../models/TeamMember';
import { phoneKeyFromParts } from '../marketing/consentRules';
import { EMAIL_RE, RecordType } from './rules';

export interface RecordCtx {
  type: RecordType;
  id: string;
  workspaceId: string;
  leadId: string | null;
  dealId: string | null;
  doc: any;
  name: string;
  email: string | null;
  phoneKey: string | null;
  gone: boolean;
  /** People who should hear about this record (owner / assignee). Never includes null. */
  ownerIds: string[];
  vars: Record<string, string>;
  facts: { originId?: string | null; originKind?: string | null; source?: string | null; status?: string | null; stage?: string | null; tags: string[]; value: number | null };
}

export const parseMoney = (v: unknown): number | null => {
  const n = Number(String(v ?? '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) && String(v ?? '').match(/\d/) ? n : null;
};
const fmtIST = (d: Date) => d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });

async function personName(id: any, model?: string | null): Promise<string> {
  if (!id) return '';
  if (model === 'TeamMember') return ((await TeamMember.findById(id).select('name').lean()) as any)?.name || '';
  if (model === 'User') return ((await User.findById(id).select('name').lean()) as any)?.name || '';
  return ((await User.findById(id).select('name').lean()) as any)?.name || ((await TeamMember.findById(id).select('name').lean()) as any)?.name || '';
}

const cleanEmail = (e: unknown): string | null => { const s = String(e ?? '').trim().toLowerCase(); return EMAIL_RE.test(s) ? s : null; };

export async function loadRecord(workspaceId: string, type: RecordType, id: string): Promise<RecordCtx | null> {
  if (!mongoose.isValidObjectId(id)) return null;
  const ws = String(workspaceId);
  const doc: any = type === 'lead'
    ? await Lead.findOne({ _id: id, workspaceId: ws }).lean()
    : await Deal.findOne({ _id: id, workspaceId: ws }).lean();
  if (!doc) return null;

  const currency = ((await User.findById(ws).select('currency').lean()) as any)?.currency || 'INR';
  const isLead = type === 'lead';
  const name = String((isLead ? doc.name : (doc.contactName || doc.dealName)) || '').trim();
  const parts = name.split(/\s+/).filter(Boolean);
  const email = cleanEmail(isLead ? doc.email : doc.contactEmail);
  const waKey = isLead ? phoneKeyFromParts(doc.whatsappCountryIso, doc.whatsapp) : phoneKeyFromParts(doc.contactWhatsappCountryIso, doc.contactWhatsapp);
  const phKey = isLead ? phoneKeyFromParts(doc.countryIso, doc.phone) : phoneKeyFromParts(doc.contactCountryIso, doc.contactPhone);
  const owner = await personName(doc.ownerId, doc.ownerModel);
  const assigned = isLead ? (await personName(doc.assignedToId, doc.assignedToModel)) || owner : owner;
  const value = parseMoney(doc.value);
  let valueText = '';
  if (value !== null) { try { valueText = new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: 0 }).format(value); } catch { valueText = String(value); } }

  const vars: Record<string, string> = {
    first_name: parts[0] || '', last_name: parts.slice(1).join(' '), full_name: name,
    email: email || '', phone: phKey ? `+${phKey}` : '', company_name: String(doc.company || ''),
    lead_source: isLead ? String(doc.source || '') : '', lead_status: isLead ? String(doc.status || '') : '',
    lead_owner: owner, assigned_user: assigned,
    deal_name: isLead ? '' : String(doc.dealName || ''), deal_value: isLead ? '' : valueText, deal_stage: isLead ? '' : String(doc.stage || ''),
    follow_up_date: doc.followUpDate ? fmtIST(new Date(doc.followUpDate)) : '',
  };
  const ownerIds = [...new Set([doc.assignedToId, doc.ownerId].filter(Boolean).map(String))];
  return {
    type, id: String(doc._id), workspaceId: ws,
    leadId: isLead ? String(doc._id) : doc.fromLeadId ? String(doc.fromLeadId) : null,
    dealId: isLead ? (doc.dealId ? String(doc.dealId) : null) : String(doc._id),
    doc, name: name || (isLead ? 'Lead' : 'Deal'), email, phoneKey: waKey || phKey, gone: !!(doc.isDeleted || doc.isSpam),
    ownerIds, vars,
    facts: { originId: isLead && doc.origin?.refId ? String(doc.origin.refId) : null, originKind: isLead ? doc.origin?.kind ?? null : null, source: isLead ? doc.source : null, status: isLead ? doc.status : null, stage: isLead ? null : doc.stage, tags: Array.isArray(doc.tags) ? doc.tags : [], value },
  };
}

/** The WhatsApp number to message: the dedicated WhatsApp number if there is one, else the phone number. */
export const whatsappKeyOf = (doc: any, type: RecordType): string | null =>
  type === 'lead' ? (phoneKeyFromParts(doc.whatsappCountryIso, doc.whatsapp) || phoneKeyFromParts(doc.countryIso, doc.phone))
    : (phoneKeyFromParts(doc.contactWhatsappCountryIso, doc.contactWhatsapp) || phoneKeyFromParts(doc.contactCountryIso, doc.contactPhone));
