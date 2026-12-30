// Maps a submitted form's phone-shaped answers onto a Lead's two number slots.
//
//   - Lead.phone    ← the form's normal phone field (a "phone"-type field, or a field labelled
//                     phone / mobile) that is NOT labelled WhatsApp.
//   - Lead.whatsapp ← only a field whose label says "WhatsApp".
//
// Previously every "phone"-type field was copied into the lead's WhatsApp number and Lead.phone
// was left empty. A plain phone field must land in Phone; WhatsApp is filled only when the form
// actually asks for a WhatsApp number.
//
// "phone"-type fields store raw national digits plus a companion `${id}__countryIso` key (set
// client-side by <PhoneInput>), so the country is carried over. Free-text fields matched only by
// label have no country of their own and keep their raw value with no countryIso.

export interface FormFieldLike {
  id: string;
  type?: string;
  label?: string;
}

export interface LeadPhones {
  phone?: string;
  countryIso?: string;
  whatsapp?: string;
  whatsappCountryIso?: string;
}

const isWhatsAppField = (f: FormFieldLike) => /whats\s*-?\s*app/i.test(f.label || '');
const looksLikePhoneLabel = (f: FormFieldLike) =>
  f.type !== 'email' && /\b(phone|mobile|cell|contact\s*(no|number|num))\b/i.test(f.label || '');

function readNumber(
  field: FormFieldLike | undefined,
  data: Record<string, any> | undefined,
): { value?: string; countryIso?: string } {
  if (!field) return {};
  const raw = data?.[field.id];
  const value = raw == null ? '' : String(raw).trim();
  if (!value) return {};
  const iso = field.type === 'phone' ? data?.[`${field.id}__countryIso`] : undefined;
  return { value, countryIso: typeof iso === 'string' && iso ? iso : undefined };
}

export function extractLeadPhones(
  fields: FormFieldLike[] | undefined,
  data: Record<string, any> | undefined,
): LeadPhones {
  const list = fields || [];

  const whatsappField = list.find(isWhatsAppField);
  const phoneField =
    list.find((f) => f.type === 'phone' && !isWhatsAppField(f)) ||
    list.find((f) => !isWhatsAppField(f) && looksLikePhoneLabel(f));

  const p = readNumber(phoneField, data);
  const w = readNumber(whatsappField, data);

  return {
    phone: p.value,
    countryIso: p.value ? p.countryIso : undefined,
    whatsapp: w.value,
    whatsappCountryIso: w.value ? w.countryIso : undefined,
  };
}
