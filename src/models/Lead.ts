import mongoose, { Document, Schema } from 'mongoose';

export type LeadCardSection = 'primary' | 'contact' | 'organisation' | 'communication' | 'social';

export interface ICustomField {
  key:     string;
  label:   string;
  value:   string;
  section?: LeadCardSection;
}

export interface ILeadActivity {
  at:     Date;
  text:   string;
  actor?: string;
  type?:  'created' | 'updated' | 'assigned' | 'converted' | 'spam' | 'note';
}
export interface ILeadComment {
  _id:         mongoose.Types.ObjectId;
  text:        string;
  authorId:    mongoose.Types.ObjectId;
  authorModel: 'User' | 'TeamMember';
  authorName:  string;
  createdAt:   Date;
  editedAt?:   Date | null;
}

const CommentSchema = new Schema<ILeadComment>(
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

export interface ISocialMedia {
  instagram?: string;
  linkedin?:  string;
  facebook?:  string;
  youtube?:   string;
}

export interface IAddress {
  line1?:      string;
  city?:       string;
  state?:      string;
  postalCode?: string;
  country?:    string;
}

export interface ICommPrefs {
  preferredContactMethod?: 'Phone' | 'Email' | 'WhatsApp' | 'SMS';
  bestTimeToContact?:      string;
  emailOptIn?:    boolean;
  smsOptIn?:      boolean;
  whatsappOptIn?: boolean;
}

export interface ILead extends Document {
  workspaceId: mongoose.Types.ObjectId;

  name:      string;
  email?:    string;
  phone?:      string;
  /** ISO 3166-1 alpha-2 country the `phone` national number belongs to (e.g. "IN").
   *  Set together with `phone` — see utils/phone.ts validatePhone(). */
  countryIso?: string;
  whatsapp?: string;
  /** ISO 3166-1 alpha-2 country the `whatsapp` national number belongs to
   *  (e.g. "IN") — independent of `countryIso` above, since a WhatsApp
   *  number can legitimately be a different country than the primary phone.
   *  Set together with whatsapp — see utils/phone.ts validatePhone(). */
  whatsappCountryIso?: string;
  title?:    string;
  company?:  string;

  address?:           IAddress;
  preferredLanguage?: string;

  companyWebsite?: string;
  industry?:       string;
  department?:     string;

  commPrefs?: ICommPrefs;

  socialMedia?: ISocialMedia;

   status?:
    | 'Assigned' | 'Not Contacted' | 'Attempted to Contact' | 'Contacted'
    | 'Follow-up Scheduled' | 'Contact in Future' | 'Interested' | 'Pre-Qualified'
    | 'Qualified' | 'Not Qualified' | 'Duplicate' | 'Junk Lead' | 'Lost Lead' | 'Converted'
    // legacy values stored in existing documents (kept for backward-compatibility)
    | 'Hot' | 'Warm' | 'Cold' | 'New' | 'Open' | 'In Progress' | 'Closed';

  source?:
    | 'Website (Organic)' | 'Website (Direct)' | 'Contact Form' | 'Google Ads'
    | 'Meta Ads' | 'LinkedIn Ads' | 'YouTube Ads' | 'Facebook' | 'Instagram'
    | 'LinkedIn' | 'WhatsApp' | 'Chat / Live Chat' | 'SEO (Organic Search)'
    | 'Email Marketing' | 'Cold Call' | 'Cold Email' | 'Business Development'
    | 'Walk-in Customer' | 'Customer Referral' | 'Employee Referral' | 'Partner Referral'
    | 'Trade Show / Expo' | 'Seminar / Webinar' | 'Offline Advertisement'
    | 'Public Relations' | 'Web Research' | 'Purchased Database' | 'Data Import'
    | 'Online Store' | 'Marketplace' | 'Existing Customer' | 'Other'
    // legacy values stored in existing documents (kept for backward-compatibility)
    | 'Referral' | 'Direct' | 'Organic' | 'Social Media' | 'Advertisement';

  value?:   string;

  temperature?: 'Hot' | 'Warm' | 'Cold' | null;

  ownerId?:       mongoose.Types.ObjectId;
  ownerModel?:    'User' | 'TeamMember';
  assignedToId?:    mongoose.Types.ObjectId;
  assignedToModel?: 'User' | 'TeamMember';

  /** Which specific form / appointment form / popup created this lead (automation can target each one). */
  origin?: { kind: 'form' | 'appointment' | 'popup'; refId: mongoose.Types.ObjectId; name: string } | null;

  tags:   string[];
  notes?: string;

  customFields: ICustomField[];

  activity:     ILeadActivity[];

  convertedToDeal: boolean;
  dealId?:         mongoose.Types.ObjectId;


  isSpam:    boolean;

  spammedAt?: Date | null;

  lastActivityAt: Date;

 
  lastFollowUpReminderAt?: Date | null;

 
  followUpDate?: Date | null;

  
  followUpReminderSentAt?: Date | null;

  // Who scheduled the current follow-up, and who last moved it.
  followUpCreatedById?: mongoose.Types.ObjectId | null;
  followUpCreatedByModel?: 'User' | 'TeamMember' | null;
  followUpCreatedByName?: string | null;
  followUpUpdatedByName?: string | null;

 
  emailKey?: string | null;
  phoneKey?: string | null;
  nameCompanyKey?: string | null;


  mergedIntoLeadId?: mongoose.Types.ObjectId | null;

  isDeleted: boolean;
  deletedAt?: Date | null;
  comments: ILeadComment[];
}

const CustomFieldSchema = new Schema<ICustomField>(
  {
    key: String, label: String, value: String,
    section: { type: String, enum: ['primary', 'contact', 'organisation', 'communication', 'social'] },
  },
  { _id: false }
);

const ActivitySchema = new Schema<ILeadActivity>(
  {
    at:    { type: Date, default: () => new Date() },
    text:  { type: String, required: true, trim: true },
    actor: { type: String },
    type:  { type: String, enum: ['created', 'updated', 'assigned', 'converted', 'spam', 'note'] },
  },
  { _id: false }
);

const SocialMediaSchema = new Schema<ISocialMedia>(
  {
    instagram: { type: String, trim: true },
    linkedin:  { type: String, trim: true },
    facebook:  { type: String, trim: true },
    youtube:   { type: String, trim: true },
  },
  { _id: false }
);

const AddressSchema = new Schema<IAddress>(
  {
    line1:      { type: String, trim: true },
    city:       { type: String, trim: true },
    state:      { type: String, trim: true },
    postalCode: { type: String, trim: true },
    country:    { type: String, trim: true },
  },
  { _id: false }
);

const CommPrefsSchema = new Schema<ICommPrefs>(
  {
    preferredContactMethod: { type: String, enum: ['Phone', 'Email', 'WhatsApp', 'SMS'] },
    bestTimeToContact:      { type: String, trim: true },
    emailOptIn:    { type: Boolean, default: false },
    smsOptIn:      { type: Boolean, default: false },
    whatsappOptIn: { type: Boolean, default: false },
  },
  { _id: false }
);



const LeadSchema = new Schema<ILead>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    name:     { type: String, required: true, trim: true },
    email:    { type: String, trim: true, lowercase: true },
     phone:    { type: String, trim: true },
    countryIso: { type: String, trim: true, uppercase: true },
    whatsapp: { type: String, trim: true },
    whatsappCountryIso: { type: String, trim: true, uppercase: true },
    title:    { type: String, trim: true },
    company:  { type: String, trim: true },

    address:           { type: AddressSchema, default: () => ({}) },
    preferredLanguage: { type: String, trim: true },

    companyWebsite: { type: String, trim: true },
    industry:       { type: String, trim: true },
    department:     { type: String, trim: true },

    commPrefs: { type: CommPrefsSchema, default: () => ({}) },

    socialMedia: { type: SocialMediaSchema, default: () => ({}) },

    status: {
  type: String,
  enum: [
    'Assigned', 'Not Contacted', 'Attempted to Contact', 'Contacted',
    'Follow-up Scheduled', 'Contact in Future', 'Interested', 'Pre-Qualified',
    'Qualified', 'Not Qualified', 'Duplicate', 'Junk Lead', 'Lost Lead', 'Converted',
    // legacy values — kept for backward-compatibility with existing documents
    'Hot', 'Warm', 'Cold', 'New', 'Open', 'In Progress', 'Closed',
  ],
  default: undefined,
},

source: {
  type: String,
  enum: [
    'Website (Organic)', 'Website (Direct)', 'Contact Form', 'Google Ads',
    'Meta Ads', 'LinkedIn Ads', 'YouTube Ads', 'Facebook', 'Instagram',
    'LinkedIn', 'WhatsApp', 'Chat / Live Chat', 'SEO (Organic Search)',
    'Email Marketing', 'Cold Call', 'Cold Email', 'Business Development',
    'Walk-in Customer', 'Customer Referral', 'Employee Referral', 'Partner Referral',
    'Trade Show / Expo', 'Seminar / Webinar', 'Offline Advertisement',
    'Public Relations', 'Web Research', 'Purchased Database', 'Data Import',
    'Online Store', 'Marketplace', 'Existing Customer', 'Other',
    // legacy values — kept for backward-compatibility with existing documents
    'Referral', 'Direct', 'Organic', 'Social Media', 'Advertisement',
  ],
},
    value: { type: String, trim: true },
    temperature: { type: String, enum: ['Hot', 'Warm', 'Cold', null], default: null },

    ownerId:    { type: Schema.Types.ObjectId, refPath: 'ownerModel',      default: null },
    ownerModel: { type: String, enum: ['User', 'TeamMember'],              default: null },

    assignedToId:    { type: Schema.Types.ObjectId, refPath: 'assignedToModel', default: null },
    assignedToModel: { type: String, enum: ['User', 'TeamMember'],               default: null },

    origin: {
      type: new Schema({
        kind:  { type: String, enum: ['form', 'appointment', 'popup'], required: true },
        refId: { type: Schema.Types.ObjectId, required: true },
        name:  { type: String, default: '', maxlength: 200 },
      }, { _id: false }),
      default: undefined,
    },
    tags:         { type: [String], default: [] },
    notes:        { type: String, trim: true },
    customFields: { type: [CustomFieldSchema], default: [] },

    activity:     { type: [ActivitySchema],    default: [] },

    convertedToDeal: { type: Boolean, default: false },
    dealId:          { type: Schema.Types.ObjectId, default: null },

    isSpam:    { type: Boolean, default: false },
    spammedAt: { type: Date,    default: null  },

    lastActivityAt: { type: Date, default: () => new Date() },
    lastFollowUpReminderAt: { type: Date, default: null },

    followUpDate:           { type: Date, default: null },
    followUpReminderSentAt: { type: Date, default: null },
    followUpCreatedById:    { type: Schema.Types.ObjectId, default: null },
    followUpCreatedByModel: { type: String, enum: ['User', 'TeamMember', null], default: null },
    followUpCreatedByName:  { type: String, default: null },
    followUpUpdatedByName:  { type: String, default: null },

    emailKey:         { type: String, default: null },
    phoneKey:         { type: String, default: null },
    nameCompanyKey:   { type: String, default: null },
    mergedIntoLeadId: { type: Schema.Types.ObjectId, ref: 'Lead', default: null },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
    comments: { type: [CommentSchema], default: [] },
  },
  { timestamps: true }
);


LeadSchema.pre('save', function () {
  const lead = this as unknown as { email?: string; phone?: string; name?: string; company?: string } & mongoose.Document;

  const email = (lead as any).email as string | undefined;
  (lead as any).emailKey = email ? email.trim().toLowerCase() : null;

  const phone = (lead as any).phone as string | undefined;
  const digitsOnly = phone ? phone.replace(/\D/g, '') : '';
  (lead as any).phoneKey = digitsOnly ? digitsOnly.slice(-10) : null; // last 10 digits — ignores country-code prefix differences

  const name = ((lead as any).name as string | undefined)?.trim().toLowerCase();
  const company = ((lead as any).company as string | undefined)?.trim().toLowerCase();
  (lead as any).nameCompanyKey = name && company ? `${name}|${company}` : null;
});

LeadSchema.index({ workspaceId: 1, status: 1 });

LeadSchema.index({ workspaceId: 1, lastActivityAt: -1 });
LeadSchema.index({ workspaceId: 1, isSpam: 1 });
LeadSchema.index({ workspaceId: 1, isDeleted: 1 });
LeadSchema.index({ workspaceId: 1, followUpDate: 1 });
LeadSchema.index({ workspaceId: 1, emailKey: 1 });
LeadSchema.index({ workspaceId: 1, phoneKey: 1 });
LeadSchema.index({ workspaceId: 1, nameCompanyKey: 1 });
LeadSchema.index({ name: 'text', company: 'text', email: 'text' });

export default mongoose.model<ILead>('Lead', LeadSchema);
