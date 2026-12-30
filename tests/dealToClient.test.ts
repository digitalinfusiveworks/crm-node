import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseClientProfile, buildClientPrefillFromDeal, sanitizeCustomFields, sanitizeCommPrefs,
} from '../src/services/clientProfile';
import Client from '../src/models/Client';
import Deal from '../src/models/Deal';
import Lead from '../src/models/Lead';
import User from '../src/models/User';
import * as notifications from '../src/services/notificationService';
import { createClient, updateClient } from '../src/controllers/clients';
import { getClientPrefill, markOutcome } from '../src/controllers/deals';

// Deal → Client conversion: the lead/deal profile fields a client now carries, the
// "Convert to client" prefill, and the rules around creating a client from a Won
// deal. Pure rules first, then the endpoints with the models stubbed (no database).

const WS = '66f1aaaaaaaaaaaaaaaaaaaa';
const ME = '66f1bbbbbbbbbbbbbbbbbbbb';
const DEAL = '66f1dddddddddddddddddddd';
const LEAD = '66f1eeeeeeeeeeeeeeeeeeee';
const CLIENT = '66f1ffffffffffffffffffff';

// ── Profile validation ───────────────────────────────────────────────────────

test('profile: only keys present in the body come back, so PUT never wipes what it did not send', () => {
  assert.deepEqual(parseClientProfile({}).profile, {});
  assert.deepEqual(parseClientProfile({ department: ' Ops ' }).profile, { department: 'Ops' });
  const r = parseClientProfile({ address: { city: ' Pune ', junk: 'x' } });
  assert.deepEqual(r.profile, { address: { city: 'Pune' } });

test('the address keeps its country (Country → State → City picker), still dropping unknown keys', () => {
  const r = parseClientProfile({ address: { country: ' India ', state: 'Uttar Pradesh', city: 'Noida', junk: 'x' } });
  assert.deepEqual(r.profile, { address: { country: 'India', state: 'Uttar Pradesh', city: 'Noida' } });
});
});

test('profile: "— None —" for preferred contact method is stripped, not stored as an invalid enum value', () => {
  const p = sanitizeCommPrefs({ preferredContactMethod: '', emailOptIn: true });
  assert.equal(p.preferredContactMethod, undefined);
  assert.equal(p.emailOptIn, true);
  assert.equal(p.smsOptIn, false);
  assert.equal(sanitizeCommPrefs({ preferredContactMethod: 'Carrier pigeon' }).preferredContactMethod, undefined);
  assert.equal(sanitizeCommPrefs({ preferredContactMethod: 'SMS' }).preferredContactMethod, 'SMS');
});

test('profile: custom fields keep their card, drop empty rows and fall back to the social card', () => {
  const out = sanitizeCustomFields([
    { key: 'a', label: 'GST', value: '27ABC', section: 'organisation' },
    { key: 'b', label: '', value: '' },
    { label: 'Pet', value: 'Dog', section: 'not-a-card' },
    'nonsense',
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { key: 'a', label: 'GST', value: '27ABC', section: 'organisation' });
  assert.equal(out[1].section, 'social');
  assert.ok(out[1].key);
  assert.deepEqual(sanitizeCustomFields('x'), []);
});

test('profile: WhatsApp is validated against its own country, and clearing it clears the country too', () => {
  const bad = parseClientProfile({ contactWhatsapp: '123', contactWhatsappCountryIso: 'IN' });
  assert.equal(bad.ok, false);
  assert.match(bad.message!, /WhatsApp/);

  const good = parseClientProfile({ contactWhatsapp: '9876543210', contactWhatsappCountryIso: 'in' });
  assert.equal(good.ok, true);
  assert.equal(good.profile.contactWhatsappCountryIso, 'IN');

  const cleared = parseClientProfile({ contactWhatsapp: '' });
  assert.equal(cleared.ok, true);
  assert.ok('contactWhatsapp' in cleared.profile && cleared.profile.contactWhatsapp === undefined);
  assert.ok('contactWhatsappCountryIso' in cleared.profile && cleared.profile.contactWhatsappCountryIso === undefined);
});

// ── Prefill mapping ──────────────────────────────────────────────────────────

const wonDeal = (over: Record<string, any> = {}) => ({
  _id: DEAL, workspaceId: WS, company: 'Acme Corp', dealName: 'Jane — Acme Corp', stage: 'won',
  contactName: 'Jane Doe', contactEmail: 'jane@acme.com',
  contactPhone: '9876543210', contactCountryIso: 'IN',
  contactWhatsapp: '501234567', contactWhatsappCountryIso: 'AE',
  companyWebsite: 'www.acme.com', industry: 'Software', department: 'Ops', preferredLanguage: 'English',
  address: { line1: '1 Main St', city: 'Pune', state: 'MH', postalCode: '411001' },
  commPrefs: { preferredContactMethod: 'Email', bestTimeToContact: 'Morning', emailOptIn: true, smsOptIn: false, whatsappOptIn: true },
  socialMedia: { linkedin: 'linkedin.com/in/jane' },
  customFields: [{ key: 'cf1', label: 'GST', value: '27ABC', section: 'organisation' }],
  notes: 'Signed the SOW', fromLeadId: LEAD, activity: [], clientId: null,
  ...over,
});

test('prefill: every lead/deal field lands on the matching client field', () => {
  const p = buildClientPrefillFromDeal(wonDeal(), { title: 'CTO', tags: ['mid-market'], source: 'Google Ads' });
  assert.equal(p.companyName, 'Acme Corp');
  assert.equal(p.contactName, 'Jane Doe');
  assert.equal(p.contactDesignation, 'CTO');
  assert.equal(p.contactPhone, '9876543210');
  assert.equal(p.contactCountryIso, 'IN');
  assert.equal(p.contactWhatsappCountryIso, 'AE'); // independent of the phone's country
  assert.equal(p.website, 'www.acme.com');
  assert.equal(p.industry, 'Software');
  assert.equal(p.department, 'Ops');
  assert.equal(p.preferredLanguage, 'English');
  assert.equal(p.address.city, 'Pune');
  assert.equal(p.commPrefs.whatsappOptIn, true);
  assert.equal(p.socialMedia.linkedin, 'linkedin.com/in/jane');
  assert.deepEqual(p.customFields.map((f) => f.section), ['organisation']);
  assert.deepEqual(p.tags, ['mid-market']);
  assert.equal(p.source, 'Google Ads');
  assert.equal(p.notes, 'Signed the SOW');
  assert.equal(String(p.sourceDealId), DEAL);
  assert.equal(String(p.sourceLeadId), LEAD);
});

test('prefill: a deal created by hand (no lead) still prefills, with empty tags and no source', () => {
  const p = buildClientPrefillFromDeal(wonDeal({ fromLeadId: undefined, contactPhone: '', contactWhatsapp: '' }));
  assert.deepEqual(p.tags, []);
  assert.equal(p.source, undefined);
  assert.equal(p.contactDesignation, undefined);
  assert.equal(p.sourceLeadId, null);
  assert.equal(p.contactCountryIso, undefined); // no phone → no stray country
  assert.equal(p.contactWhatsappCountryIso, undefined);
});

// ── Endpoints (models stubbed) ───────────────────────────────────────────────

function chain(result: any): any {
  const p: any = Promise.resolve(result);
  for (const m of ['select', 'lean', 'sort', 'limit', 'populate']) p[m] = () => p;
  return p;
}
function doc(fields: Record<string, any>) {
  const d: any = {
    ...fields,
    saved: 0,
    async save() { this.saved += 1; return this; },
    toObject() { const { saved, save, toObject, ...rest } = this; return rest; },
  };
  return d;
}
function mockRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}
const ownerReq = (extra: Record<string, any> = {}): any =>
  ({ workspaceId: WS, userId: ME, accountType: 'owner', query: {}, body: {}, params: {}, ...extra });
const stubActor = (t: any) => t.mock.method(User, 'findById', () => chain({ _id: ME, name: 'Asha' }));

test('GET /deals/:id/client-prefill: a deal that is not won cannot be converted', async (t) => {
  t.mock.method(Deal, 'findOne', () => Promise.resolve(doc(wonDeal({ stage: 'neg' }))));
  const res = mockRes();
  await getClientPrefill(ownerReq({ params: { id: DEAL } }), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /won deal/);
});

test('GET /deals/:id/client-prefill: returns the prefill, with job title / tags / source from the lead', async (t) => {
  t.mock.method(Deal, 'findOne', () => Promise.resolve(doc(wonDeal())));
  t.mock.method(Client, 'findOne', () => chain(null));
  t.mock.method(Lead, 'findOne', () => chain({ title: 'CTO', tags: ['vip'], source: 'Referral' }));
  const res = mockRes();
  await getClientPrefill(ownerReq({ params: { id: DEAL } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.alreadyConverted, false);
  assert.equal(res.body.prefill.companyName, 'Acme Corp');
  assert.equal(res.body.prefill.contactDesignation, 'CTO');
  assert.deepEqual(res.body.prefill.tags, ['vip']);
});

test('GET /deals/:id/client-prefill: an already-converted deal returns its client instead (incl. legacy auto-created ones)', async (t) => {
  t.mock.method(Deal, 'findOne', () => Promise.resolve(doc(wonDeal())));
  // deal.clientId is empty (won before the Convert button) — found via Client.sourceDealId
  t.mock.method(Client, 'findOne', (filter: any) =>
    chain(String(filter.sourceDealId) === DEAL ? { _id: CLIENT, companyName: 'Acme Corp' } : null));
  const res = mockRes();
  await getClientPrefill(ownerReq({ params: { id: DEAL } }), res);
  assert.equal(res.body.alreadyConverted, true);
  assert.equal(res.body.client.companyName, 'Acme Corp');
  assert.equal(res.body.prefill, undefined);
});

test('PATCH /deals/:id/outcome/won no longer creates a client by itself', async (t) => {
  const deal = doc(wonDeal({ stage: 'neg', ownerId: ME, ownerModel: 'User', probability: 70 }));
  deal.activity = [];
  t.mock.method(Deal, 'findOne', () => Promise.resolve(deal));
  stubActor(t);
  t.mock.method(notifications, 'createActivityNotification', async () => undefined);
  const create = t.mock.method(Client, 'create', async () => { throw new Error('must not be called'); });
  const findOne = t.mock.method(Client, 'findOne', () => chain(null));

  const res = mockRes();
  await markOutcome(ownerReq({ params: { id: DEAL, outcome: 'won' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(deal.stage, 'won');
  assert.equal(create.mock.callCount(), 0);
  assert.equal(findOne.mock.callCount(), 0);
});

const createBody = (over: Record<string, any> = {}) => ({
  companyName: 'Acme Corp', sourceDealId: DEAL, contactName: 'Jane Doe',
  contactWhatsapp: '501234567', contactWhatsappCountryIso: 'AE',
  address: { city: 'Pune' }, commPrefs: { preferredContactMethod: '', emailOptIn: true },
  customFields: [{ key: 'cf1', label: 'GST', value: '27ABC', section: 'organisation' }],
  ...over,
});

test('POST /clients with sourceDealId: refuses a deal that is not won', async (t) => {
  stubActor(t);
  t.mock.method(Deal, 'findOne', () => Promise.resolve(doc(wonDeal({ stage: 'lost' }))));
  const create = t.mock.method(Client, 'create', async () => ({}));
  const res = mockRes();
  await createClient(ownerReq({ body: createBody() }), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /won deal/);
  assert.equal(create.mock.callCount(), 0);
});

test('POST /clients with sourceDealId: a deal can only be converted once (409 + the existing client)', async (t) => {
  stubActor(t);
  t.mock.method(Deal, 'findOne', () => Promise.resolve(doc(wonDeal({ clientId: CLIENT }))));
  t.mock.method(Client, 'findOne', () => chain({ _id: CLIENT, companyName: 'Acme Corp' }));
  const create = t.mock.method(Client, 'create', async () => ({}));
  const res = mockRes();
  await createClient(ownerReq({ body: createBody() }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.alreadyConverted, true);
  assert.equal(create.mock.callCount(), 0);
});

test('POST /clients with sourceDealId: creates the client with every profile field, then stamps the deal', async (t) => {
  stubActor(t);
  const deal = doc(wonDeal());
  deal.activity = [];
  t.mock.method(Deal, 'findOne', () => Promise.resolve(deal));
  t.mock.method(Client, 'findOne', () => chain(null));
  const create = t.mock.method(Client, 'create', async (data: any) => doc({ _id: CLIENT, ...data }));

  const res = mockRes();
  await createClient(ownerReq({ body: createBody() }), res);

  assert.equal(res.statusCode, 201);
  const saved = create.mock.calls[0].arguments[0];
  assert.equal(String(saved.sourceDealId), DEAL);
  assert.equal(String(saved.sourceLeadId), LEAD, 'falls back to the deal\'s originating lead');
  assert.equal(saved.contactWhatsappCountryIso, 'AE');
  assert.deepEqual(saved.address, { city: 'Pune' });
  assert.equal(saved.commPrefs.preferredContactMethod, undefined);
  assert.equal(saved.commPrefs.emailOptIn, true);
  assert.equal(saved.customFields[0].section, 'organisation');
  assert.match(saved.activity[0].text, /created from won deal/);

  assert.equal(String(deal.clientId), CLIENT);
  assert.equal(deal.saved, 1);
  assert.equal(deal.activity[0].type, 'converted');
});

test('POST /clients with sourceDealId: same company already a client → offered, and "link to existing" attaches the deal instead', async (t) => {
  stubActor(t);
  const deal = doc(wonDeal());
  deal.activity = [];
  t.mock.method(Deal, 'findOne', () => Promise.resolve(deal));
  const existing = doc({ _id: CLIENT, companyName: 'Acme Corp', activity: [], sourceDealId: null, sourceLeadId: null });
  t.mock.method(Client, 'findOne', (filter: any) => {
    if (filter.sourceDealId) return chain(null);          // not converted yet
    if (filter.companyNameKey) return chain(existing);     // duplicate check
    return Promise.resolve(existing);                      // link step loads the document
  });
  const create = t.mock.method(Client, 'create', async () => ({}));

  // 1) no flag → the caller gets the duplicate prompt, nothing is created or linked
  let res = mockRes();
  await createClient(ownerReq({ body: createBody() }), res);
  assert.equal(res.body.duplicate, true);
  assert.equal(deal.saved, 0);

  // 2) linkToExisting → deal attached to the existing client, no second client
  res = mockRes();
  await createClient(ownerReq({ body: createBody({ linkToExisting: true }) }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.linked, true);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(String(deal.clientId), CLIENT);
  assert.equal(String(existing.sourceDealId), DEAL);
});

test('PUT /clients/:id: saves the new profile fields and leaves untouched ones alone', async (t) => {
  stubActor(t);
  const client = doc({
    _id: CLIENT, companyName: 'Acme Corp', companyNameKey: 'acme corp', activity: [],
    department: 'Ops', address: { city: 'Pune' },
  });
  t.mock.method(Client, 'findOne', () => Promise.resolve(client));
  const res = mockRes();
  await updateClient(ownerReq({ params: { id: CLIENT }, body: { socialMedia: { instagram: '@acme' }, preferredLanguage: 'Hindi' } }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(client.socialMedia, { instagram: '@acme' });
  assert.equal(client.preferredLanguage, 'Hindi');
  assert.equal(client.department, 'Ops');
  assert.deepEqual(client.address, { city: 'Pune' });
});

test('PUT /clients/:id: a bad WhatsApp number is a 400 and nothing is saved', async (t) => {
  stubActor(t);
  const client = doc({ _id: CLIENT, companyName: 'Acme Corp', companyNameKey: 'acme corp', activity: [] });
  t.mock.method(Client, 'findOne', () => Promise.resolve(client));
  const res = mockRes();
  await updateClient(ownerReq({ params: { id: CLIENT }, body: { contactWhatsapp: '12', contactWhatsappCountryIso: 'IN' } }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(client.saved, 0);
});
