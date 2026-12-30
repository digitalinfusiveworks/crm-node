import mongoose, { Document, Schema } from 'mongoose';

// Same five cards as the Lead / Deal drawers — a custom field is pinned to the
// card it was added under, so it renders in the same place after conversion.
export type ClientCardSection = 'primary' | 'contact' | 'organisation' | 'communication' | 'social';
export const CLIENT_CARD_SECTIONS: ClientCardSection[] = ['primary', 'contact', 'organisation', 'communication', 'social'];

export interface ICustomField {
  key:      string;
  label:    string;
  value:    string;
  section?: ClientCardSection;
}

export interface IClientAddress {
  line1?:      string;
  city?:       string;
  state?:      string;
  postalCode?: string;
  country?:    string;
}

export interface IClientCommPrefs {
  preferredContactMethod?: 'Phone' | 'Email' | 'WhatsApp' | 'SMS';
  bestTimeToContact?:      string;
  emailOptIn?:    boolean;
  smsOptIn?:      boolean;
  whatsappOptIn?: boolean;
}

export interface IClientSocialMedia {
  instagram?: string;
  linkedin?:  string;
  facebook?:  string;
  youtube?:   string;
}

export interface IClientActivity {
  at:     Date;
  text:   string;
  actor?: string;
  // Deliberately NOT a strict enum. Client Directory is a hub other modules
  // (Projects, Invoices, Quotations, Payments) will plug into later — each
  // will log its own activity type here ('invoice_paid', 'milestone_done',
  // etc.) without needing a schema change on this model.
  type?:  string;
}

export interface IClientComment {
  _id:         mongoose.Types.ObjectId;
  text:        string;
  authorId:    mongoose.Types.ObjectId;
  authorModel: 'User' | 'TeamMember';
  authorName:  string;
  createdAt:   Date;
  editedAt?:   Date | null;
}

const CommentSchema = new Schema<IClientComment>(
  {
    text:        { type: String, required: true, trim: true },
    authorId:    { type: Schema.Types.ObjectId, refPath: 'authorModel', required: true },
    authorModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    authorName:  { type: String, required: true },
    createdAt:   { type: Date, default: () => new Date() },
    editedAt:    { type: Date, default: null },
  },
  { _id: true }
);

const ActivitySchema = new Schema<IClientActivity>(
  {
    at:    { type: Date, default: () => new Date() },
    text:  { type: String, required: true, trim: true },
    actor: { type: String },
    type:  { type: String },
  },
  { _id: false }
);

const CustomFieldSchema = new Schema<ICustomField>(
  {
    key: String, label: String, value: String,
    section: { type: String, enum: CLIENT_CARD_SECTIONS },
  },
  { _id: false }
);

const AddressSchema = new Schema<IClientAddress>(
  {
    line1:      { type: String, trim: true },
    city:       { type: String, trim: true },
    state:      { type: String, trim: true },
    postalCode: { type: String, trim: true },
    country:    { type: String, trim: true },
  },
  { _id: false }
);

const CommPrefsSchema = new Schema<IClientCommPrefs>(
  {
    preferredContactMethod: { type: String, enum: ['Phone', 'Email', 'WhatsApp', 'SMS'] },
    bestTimeToContact:      { type: String, trim: true },
    emailOptIn:    { type: Boolean, default: false },
    smsOptIn:      { type: Boolean, default: false },
    whatsappOptIn: { type: Boolean, default: false },
  },
  { _id: false }
);

const SocialMediaSchema = new Schema<IClientSocialMedia>(
  {
    instagram: { type: String, trim: true },
    linkedin:  { type: String, trim: true },
    facebook:  { type: String, trim: true },
    youtube:   { type: String, trim: true },
  },
  { _id: false }
);

export const CLIENT_TIERS = ['Standard', 'Premium', 'Enterprise'] as const;
export type ClientTier = typeof CLIENT_TIERS[number];

export const CLIENT_STATUSES = ['Active', 'Inactive', 'Churned'] as const;
export type ClientStatus = typeof CLIENT_STATUSES[number];

export interface IClient extends Document {
  workspaceId: mongoose.Types.ObjectId;

  // Display name — stored exactly as entered (trimmed, casing preserved).
  companyName: string;
  // Normalized (lowercased, whitespace-collapsed) — internal only, never
  // shown in the UI. Used exclusively for duplicate-company matching.
  companyNameKey: string;

  legalName?:  string;
  industry?:   string;
  companySize?: string;
  website?:    string;
  linkedIn?:   string;

  
  logoKey?: string | null;

  contactName?:        string;
  contactDesignation?: string;
  contactEmail?:       string;
  contactPhone?:       string;
  /** ISO 3166-1 alpha-2 country the `contactPhone` national number belongs to
   *  (e.g. "IN"). Set together with contactPhone — see utils/phone.ts validatePhone(). */
  contactCountryIso?:  string;
  /** WhatsApp number — independent of contactPhone, so it may belong to a
   *  different country. Same pair as Lead.whatsapp / Deal.contactWhatsapp. */
  contactWhatsapp?:           string;
  contactWhatsappCountryIso?: string;

  // ── Same profile fields the Lead and Deal cards carry, so nothing is lost
  //    (or has to be re-typed) when a Won deal is converted to a client. ──
  address?:           IClientAddress;
  /** Tax facts the tax engine reads: customer status and tax ID. Written only through /api/finance/tax/clients/:id/profile. */
  taxProfile?: { customerStatus?: string; taxId?: string; taxIdCountry?: string; taxIdState?: string };
  preferredLanguage?: string;
  department?:        string;
  commPrefs?:         IClientCommPrefs;
  socialMedia?:       IClientSocialMedia;
  /** Lead source carried over from the originating lead (free text on purpose —
   *  the lead source list changes over time and old values must stay readable). */
  source?:            string;

  accountManagerId?:    mongoose.Types.ObjectId;
  accountManagerModel?: 'User' | 'TeamMember';

  
  clientTier: ClientTier;
  status:     ClientStatus;
  clientSince: Date;

  // Provenance — how this client came to exist. Both optional: a client can
  // be created manually with no lead/deal behind it.
  sourceLeadId?: mongoose.Types.ObjectId;
  sourceDealId?: mongoose.Types.ObjectId;

  tags:  string[];
  notes?: string;

  customFields: ICustomField[];
  activity:     IClientActivity[];
  comments:     IClientComment[];

  lastActivityAt: Date;

  isDeleted: boolean;
  deletedAt?: Date | null;
}

const ClientSchema = new Schema<IClient>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    companyName:    { type: String, required: true, trim: true },
    companyNameKey: { type: String, required: true, trim: true, lowercase: true },

    legalName:   { type: String, trim: true },
    industry:    { type: String, trim: true },
    companySize: { type: String, trim: true },
    website:     { type: String, trim: true },
    linkedIn:    { type: String, trim: true },
    logoKey:     { type: String, trim: true, default: null },

    contactName:        { type: String, trim: true },
    contactDesignation: { type: String, trim: true },
    contactEmail:        { type: String, trim: true, lowercase: true },
    contactPhone:        { type: String, trim: true },
    contactCountryIso:   { type: String, trim: true, uppercase: true },
    contactWhatsapp:           { type: String, trim: true },
    contactWhatsappCountryIso: { type: String, trim: true, uppercase: true },

    address:           { type: AddressSchema,     default: () => ({}) },
    taxProfile: {
      customerStatus: { type: String, enum: ['registered', 'unregistered', 'consumer', 'government'] },
      taxId:          { type: String, trim: true },
      taxIdCountry:   { type: String, trim: true, uppercase: true },
      taxIdState:     { type: String, enum: ['unverified', 'format_valid'] },
    },
    preferredLanguage: { type: String, trim: true },
    department:        { type: String, trim: true },
    commPrefs:         { type: CommPrefsSchema,   default: () => ({}) },
    socialMedia:       { type: SocialMediaSchema, default: () => ({}) },
    source:            { type: String, trim: true },

    accountManagerId:    { type: Schema.Types.ObjectId, refPath: 'accountManagerModel', default: null },
    accountManagerModel: { type: String, enum: ['User', 'TeamMember'], default: null },

    

    clientTier: { type: String, enum: CLIENT_TIERS, default: 'Standard' },
    status:     { type: String, enum: CLIENT_STATUSES, default: 'Active' },
    clientSince: { type: Date, default: () => new Date() },

    sourceLeadId: { type: Schema.Types.ObjectId, ref: 'Lead', default: null },
    sourceDealId: { type: Schema.Types.ObjectId, ref: 'Deal', default: null },

    tags:  { type: [String], default: [] },
    notes: { type: String, trim: true },

    customFields: { type: [CustomFieldSchema], default: [] },
    activity:     { type: [ActivitySchema],    default: [] },
    comments:     { type: [CommentSchema],     default: [] },

    lastActivityAt: { type: Date, default: () => new Date() },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

// One active client per normalized company name, per workspace. Backs up the
// app-level duplicate-detection check (see controllers/clients.ts) with a
// hard DB guarantee — same partial-unique pattern used by Role's name index.
ClientSchema.index(
  { workspaceId: 1, companyNameKey: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);

ClientSchema.index({ workspaceId: 1, status: 1 });
ClientSchema.index({ workspaceId: 1, sourceDealId: 1 });

ClientSchema.index({ workspaceId: 1, isDeleted: 1 });
ClientSchema.index({ workspaceId: 1, lastActivityAt: -1 });
ClientSchema.index({ companyName: 'text', contactName: 'text', contactEmail: 'text' });

export default mongoose.model<IClient>('Client', ClientSchema);