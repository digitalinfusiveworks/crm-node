import { Schema, model, Document, Types } from 'mongoose';
import { LEAD_STATUS_OPTIONS, LEAD_SOURCE_OPTIONS, LEAD_TEMPERATURE_OPTIONS } from '../constants/leadOptions';

export interface IDealActivity {
  at:     Date;
  text:   string;
  actor?: string;
  type?:  'created' | 'updated' | 'moved' | 'won' | 'lost' | 'spam' | 'note' | 'converted';
}

export interface IDealComment {
  _id:         Types.ObjectId;
  text:        string;
  authorId:    Types.ObjectId;
  authorModel: 'User' | 'TeamMember';
  authorName:  string;
  createdAt:   Date;
  editedAt?:   Date | null;
}

export type DealCardSection = 'primary' | 'contact' | 'organisation' | 'communication' | 'social';

export interface IDealCustomField {
  key:     string;
  label:   string;
  value:   string;
  section?: DealCardSection;
}

export interface IDealSocialMedia {
  instagram?: string;
  linkedin?:  string;
  facebook?:  string;
  youtube?:   string;
}

export interface IDealAddress {
  line1?:      string;
  city?:       string;
  state?:      string;
  postalCode?: string;
  country?:    string;
}

export interface IDealCommPrefs {
  preferredContactMethod?: 'Phone' | 'Email' | 'WhatsApp' | 'SMS';
  bestTimeToContact?:      string;
  emailOptIn?:    boolean;
  smsOptIn?:      boolean;
  whatsappOptIn?: boolean;
}

export interface IDeal extends Document {
  workspaceId: Types.ObjectId;
  company: string;
  dealName: string;
  value: string;           
  stage: 'lead' | 'qual' | 'prop' | 'neg' | 'won' | 'lost';
  segment: 'Enterprise' | 'Mid-market' | 'SMB';
  probability: number;    
  probabilityFactors?: Array<{ name: string; pts: number; desc: string }>;
  ownerId: Types.ObjectId;
  ownerModel: 'User' | 'TeamMember';
  contactName?: string;
  contactEmail?: string;
  contactPhone?: string; 
  /** ISO 3166-1 alpha-2 country the `contactPhone` national number belongs to
   *  (e.g. "IN"). Set together with contactPhone — see utils/phone.ts validatePhone(). */
  contactCountryIso?: string;
  contactWhatsapp?: string;
  /** ISO 3166-1 alpha-2 country the `contactWhatsapp` national number
   *  belongs to — independent of `contactCountryIso` above, since a
   *  WhatsApp number can legitimately be a different country than the
   *  primary phone. Set together with contactWhatsapp. */
  contactWhatsappCountryIso?: string;
  expectedClose?: Date;
  notes?: string;
  fromLeadId?: Types.ObjectId;
  /** Set when a Won deal is converted to a client (see POST /api/clients with sourceDealId). */
  clientId?: Types.ObjectId | null;
  daysOpen: number;
  stageEnteredAt: Date;  
  activity: IDealActivity[];
comments: IDealComment[];

  address?:           IDealAddress;
  preferredLanguage?: string;

  companyWebsite?: string;
  industry?:       string;
  department?:     string;

  commPrefs?: IDealCommPrefs;

  socialMedia?: IDealSocialMedia;

  customFields: IDealCustomField[];

  contactStatus?: string | null;
  temperature?: 'Hot' | 'Warm' | 'Cold' | null;
  source?: string | null;
  tags: string[];
  assignedToId?: Types.ObjectId | null;
  assignedToModel?: 'User' | 'TeamMember' | null;
  isSpam:    boolean;
 spammedAt?: Date | null;

  
  lastFollowUpReminderAt?: Date | null;

 
  followUpDate?: Date | null;

  
  followUpReminderSentAt?: Date | null;

  // Who scheduled the current follow-up, and who last moved it.
  followUpCreatedById?: Types.ObjectId | null;
  followUpCreatedByModel?: 'User' | 'TeamMember' | null;
  followUpCreatedByName?: string | null;
  followUpUpdatedByName?: string | null;

  isDeleted: boolean;
  deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}
const CommentSchema = new Schema<IDealComment>(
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

const DealCustomFieldSchema = new Schema<IDealCustomField>(
  {
    key: String, label: String, value: String,
    section: { type: String, enum: ['primary', 'contact', 'organisation', 'communication', 'social'] },
  },
  { _id: false }
);

const DealSocialMediaSchema = new Schema<IDealSocialMedia>(
  {
    instagram: { type: String, trim: true },
    linkedin:  { type: String, trim: true },
    facebook:  { type: String, trim: true },
    youtube:   { type: String, trim: true },
  },
  { _id: false }
);

const DealAddressSchema = new Schema<IDealAddress>(
  {
    line1:      { type: String, trim: true },
    city:       { type: String, trim: true },
    state:      { type: String, trim: true },
    postalCode: { type: String, trim: true },
    country:    { type: String, trim: true },
  },
  { _id: false }
);

const DealCommPrefsSchema = new Schema<IDealCommPrefs>(
  {
    preferredContactMethod: { type: String, enum: ['Phone', 'Email', 'WhatsApp', 'SMS'] },
    bestTimeToContact:      { type: String, trim: true },
    emailOptIn:    { type: Boolean, default: false },
    smsOptIn:      { type: Boolean, default: false },
    whatsappOptIn: { type: Boolean, default: false },
  },
  { _id: false }
);
const dealSchema = new Schema<IDeal>(
  {
    workspaceId:   { type: Schema.Types.ObjectId, required: true, index: true },
    company:       { type: String, required: true },
    dealName:      { type: String, required: true },
    value:         { type: String, default: '$0' },
    stage:         { type: String, enum: ['lead', 'qual', 'prop', 'neg', 'won', 'lost'], default: 'lead' },
    segment:       { type: String, enum: ['Enterprise', 'Mid-market', 'SMB'], default: 'Mid-market' },
    probability:   { type: Number, default: 10 },
    probabilityFactors: [{ name: String, pts: Number, desc: String }],
    ownerId:       { type: Schema.Types.ObjectId, required: true },
    ownerModel:    { type: String, enum: ['User', 'TeamMember'], required: true },
    contactName:   { type: String },
    contactEmail:  { type: String },
    contactPhone:  { type: String, trim: true }, 
    contactCountryIso: { type: String, trim: true, uppercase: true },
    contactWhatsapp: { type: String, trim: true },
    contactWhatsappCountryIso: { type: String, trim: true, uppercase: true },
    expectedClose: { type: Date },
    notes:         { type: String, default: '' },
    fromLeadId:    { type: Schema.Types.ObjectId, ref: 'Lead' },
    clientId:      { type: Schema.Types.ObjectId, ref: 'Client', default: null },
    daysOpen:      { type: Number, default: 0 },
    stageEnteredAt:{ type: Date, default: () => new Date() },
    comments: { type: [CommentSchema], default: [] },
    activity:      [{
      at:    { type: Date, default: () => new Date() },
      text:  { type: String, required: true },
      actor: { type: String },
      type:  { type: String, enum: ['created', 'updated', 'moved', 'won', 'lost', 'spam', 'note', 'converted'] },
    }],

    address:           { type: DealAddressSchema, default: () => ({}) },
    preferredLanguage: { type: String, trim: true },

    companyWebsite: { type: String, trim: true },
    industry:       { type: String, trim: true },
    department:     { type: String, trim: true },

    commPrefs: { type: DealCommPrefsSchema, default: () => ({}) },

    socialMedia: { type: DealSocialMediaSchema, default: () => ({}) },

    customFields: { type: [DealCustomFieldSchema], default: [] },

    contactStatus:   { type: String, enum: [...LEAD_STATUS_OPTIONS, null], default: null },
    temperature:     { type: String, enum: [...LEAD_TEMPERATURE_OPTIONS, null], default: null },
    source:          { type: String, enum: [...LEAD_SOURCE_OPTIONS, null], default: null },
    tags:            { type: [String], default: [] },
    assignedToId:    { type: Schema.Types.ObjectId, refPath: 'assignedToModel', default: null },
    assignedToModel: { type: String, enum: ['User', 'TeamMember', null], default: null },

    isSpam:    { type: Boolean, default: false },
    spammedAt: { type: Date,    default: null  },
    lastFollowUpReminderAt: { type: Date, default: null },

    followUpDate:           { type: Date, default: null },
    followUpReminderSentAt: { type: Date, default: null },
    followUpCreatedById:    { type: Schema.Types.ObjectId, default: null },
    followUpCreatedByModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    followUpCreatedByName:  { type: String, default: null },
    followUpUpdatedByName:  { type: String, default: null },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

dealSchema.index({ workspaceId: 1, stage: 1 });
dealSchema.index({ workspaceId: 1, updatedAt: 1 });
dealSchema.index({ workspaceId: 1, followUpDate: 1 });
dealSchema.index({ workspaceId: 1, assignedToId: 1 });
dealSchema.index({ workspaceId: 1, isSpam: 1 });
dealSchema.index({ workspaceId: 1, isDeleted: 1 });

// One lead can only ever produce one *live* deal through Lead.convertToDeal.
// Scoped to isDeleted: false (same pattern as Client.companyNameKey) so a
// soft-deleted deal doesn't permanently block that lead from being converted
// again. This is the DB-level backstop behind the fromLeadId existence check
// in convertToDeal — it's what actually stops a duplicate Deal from being
// created if two convert requests for the same lead race past that check.
dealSchema.index(
  { fromLeadId: 1 },
  { unique: true, partialFilterExpression: { fromLeadId: { $exists: true }, isDeleted: false } }
);

export default model<IDeal>('Deal', dealSchema);