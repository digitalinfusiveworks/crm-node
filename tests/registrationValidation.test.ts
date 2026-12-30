import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import User from '../src/models/User';
import TeamMember from '../src/models/TeamMember';
import {
  checkName, checkJobTitle, checkEmail, checkPassword, checkCompanyName, checkWebsite, checkIndustry,
  checkCompanySize, checkLegalEntity, checkBusinessCountry, checkPostalCode, checkStreet, checkCity, checkState, checkTaxId,
  validateAccount, validateCompany, validateBusiness,
} from '../src/utils/registrationValidation';
import { INDUSTRIES, COMPANY_SIZES, LEGAL_ENTITIES, BUSINESS_COUNTRIES } from '../src/config/registrationOptions';
import { register, saveCompany, saveBusiness, verifyOtp, resetPassword, changePassword } from '../src/controllers/auth';

const okv = (r: any) => { assert.equal(r.error, undefined, JSON.stringify(r)); return r.value; };
const err = (r: any, field?: string) => { assert.ok(r.error, 'expected an error but got ' + JSON.stringify(r)); if (field) assert.equal(r.field, field); return r.error as string; };

// ── the option lists are pinned (crm-front/src/utils/registrationValidation.test.js pins the same literals) ──
test('option lists match the sign-up wizard exactly', () => {
  assert.deepEqual([...INDUSTRIES], ['Real Estate', 'Field Sales / Pharma / FMCG', 'Ecommerce / D2C', 'Marketing Agencies', 'IT / SaaS', 'Education', 'B2B Manufacturing', 'Healthcare', 'Telecom / Support-Heavy', 'Finance & Insurance', 'Automobile', 'Travel & Hospitality', 'Construction', 'Legal Services', 'HR & Recruitment', 'Events & Entertainment', 'Retail', 'Logistics & Supply Chain', 'Beauty & Wellness', 'Home Services', 'Professional Services', 'NGO & Government', 'Agriculture & AgriTech', 'Others']);
  assert.deepEqual([...COMPANY_SIZES], ['1-10', '11-50', '51-200', '201+']);
  assert.deepEqual([...LEGAL_ENTITIES], ['LLC', 'C-Corp', 'S-Corp', 'Sole Proprietor', 'Partnership', 'Non-profit']);
  assert.equal(BUSINESS_COUNTRIES.at(-1), 'Other');
  assert.ok(BUSINESS_COUNTRIES.includes('India') && BUSINESS_COUNTRIES.includes('United States'));
});

// ── step 1 fields ──
test('name: 2–80 letters, spaces and . \' - ; international names pass, markup and digits do not', () => {
  assert.equal(okv(checkName('  Jordan   Blake ')), 'Jordan Blake');
  for (const n of ['Ravi Kumar', "Conan O'Brien", 'Anne-Marie', 'José Núñez', 'अमित शर्मा', 'Li Wei']) okv(checkName(n));
  for (const n of ['', '   ', 'A', 'x'.repeat(81), 'Bob123', '<script>', 'Jo@hn', '12345']) err(checkName(n), 'name');
  err(checkName(undefined), 'name'); err(checkName({ $ne: '' }), 'name'); err(checkName(['Jo']), 'name'); err(checkName(42), 'name');
});

test('job title: real text, 2–80, no markup', () => {
  assert.equal(okv(checkJobTitle(' VP of Sales ')), 'VP of Sales');
  okv(checkJobTitle('Head of R&D (APAC)'));
  for (const t of ['', 'x', 'y'.repeat(81), '<b>CEO</b>', '12345', '---']) err(checkJobTitle(t), 'jobTitle');
  err(checkJobTitle({}), 'jobTitle');
});

test('email: must be a real address; it is trimmed and lower-cased; objects are refused', () => {
  assert.equal(okv(checkEmail('  Jordan@Acme.COM ')), 'jordan@acme.com');
  okv(checkEmail('first.last+tag@sub.example.co.in'));
  for (const e of ['', 'plain', 'a@b', 'a@@b.com', '@x.com', 'a@.com', 'a@b..com', '.a@b.com', 'a.@b.com', 'a b@c.com', 'a@b.c', 'a@-b.com', 'a@b.com ,c@d.com', `${'x'.repeat(65)}@a.com`, `a@${'x'.repeat(250)}.com`]) err(checkEmail(e), 'email');
  err(checkEmail({ $gt: '' }), 'email'); err(checkEmail(['a@b.com']), 'email'); err(checkEmail(null), 'email');
});

test('password: 8–72 bytes with a letter and a number', () => {
  okv(checkPassword('Tulip7Harbor')); okv(checkPassword('correct horse 9')); okv(checkPassword('Tulip7Harbor'.repeat(6))); // 72 bytes
  assert.match(err(checkPassword('short1'), 'password'), /at least 8/);
  assert.match(err(checkPassword('allletters'), 'password'), /letter and one number/);
  assert.match(err(checkPassword('12345678'), 'password'), /letter and one number/);
  assert.match(err(checkPassword('p'.repeat(73) + '1')), /too long/);
  assert.match(err(checkPassword('é'.repeat(40) + '1')), /too long/, 'counted in bytes, not characters');
  err(checkPassword(''), 'password'); err(checkPassword(undefined), 'password'); err(checkPassword(12345678), 'password'); err(checkPassword({ a: 1 }), 'password');
  assert.equal(err(checkPassword('x', 'newPassword', 'New password'), 'newPassword'), 'New password must be at least 8 characters');
});

test('whole step 1: first bad field wins, and the Terms box must be ticked', () => {
  const good = { name: 'Jordan Blake', jobTitle: 'VP of Sales', email: 'Jordan@Acme.com', password: 'Tulip7Harbor', acceptedTerms: true };
  assert.deepEqual(okv(validateAccount(good)), { name: 'Jordan Blake', jobTitle: 'VP of Sales', email: 'jordan@acme.com', password: 'Tulip7Harbor' });
  err(validateAccount({ ...good, name: '' }), 'name');
  err(validateAccount({ ...good, jobTitle: '' }), 'jobTitle');
  err(validateAccount({ ...good, email: 'nope' }), 'email');
  err(validateAccount({ ...good, password: 'weak' }), 'password');
  err(validateAccount({ ...good, acceptedTerms: false }), 'acceptedTerms');
  err(validateAccount({ ...good, acceptedTerms: 'true' }), 'acceptedTerms');
  err(validateAccount({ ...good, acceptedTerms: undefined }), 'acceptedTerms');
});

// ── step 3 ──
test('company name, website, industry and size', () => {
  assert.equal(okv(checkCompanyName('  Acme   Corporation ')), 'Acme Corporation');
  okv(checkCompanyName('3M')); okv(checkCompanyName('Müller & Söhne GmbH'));
  for (const n of ['', 'A', '<img>', '!!!', 'z'.repeat(121)]) err(checkCompanyName(n), 'companyName');

  assert.equal(okv(checkWebsite('')), ''); assert.equal(okv(checkWebsite(undefined)), '');
  assert.equal(okv(checkWebsite('acme.com')), 'https://acme.com');
  assert.equal(okv(checkWebsite('http://www.acme.co.in/about')), 'http://www.acme.co.in/about');
  assert.equal(okv(checkWebsite(' https://acme.com/ ')), 'https://acme.com');
  for (const w of ['javascript:alert(1)', 'ftp://acme.com', 'https://', 'not a url', 'localhost', 'http://192', 'https://user:pw@acme.com', 'data:text/html,hi', 'acme', 'https://' + 'a'.repeat(210) + '.com']) err(checkWebsite(w), 'website');
  err(checkWebsite({ href: 'x' }), 'website');

  for (const i of INDUSTRIES) okv(checkIndustry(i));
  err(checkIndustry(''), 'industry'); err(checkIndustry('Space Mining'), 'industry'); err(checkIndustry(['IT / SaaS']), 'industry');
  for (const s of COMPANY_SIZES) okv(checkCompanySize(s));
  err(checkCompanySize(''), 'size'); err(checkCompanySize('1000'), 'size'); err(checkCompanySize(11), 'size');
});

test('whole step 3', () => {
  const good = { companyName: 'Acme Corporation', website: 'acme.com', industry: 'IT / SaaS', size: '11-50' };
  assert.deepEqual(okv(validateCompany(good)), { name: 'Acme Corporation', website: 'https://acme.com', industry: 'IT / SaaS', size: '11-50' });
  assert.deepEqual(okv(validateCompany({ ...good, website: undefined })).website, '');
  err(validateCompany({ ...good, companyName: '' }), 'companyName');
  err(validateCompany({ ...good, industry: 'x' }), 'industry');
  err(validateCompany({ ...good, size: '' }), 'size');
  err(validateCompany({ ...good, website: 'javascript:1' }), 'website');
});

// ── step 5 ──
test('postal codes follow the country, not one numbers-only rule', () => {
  assert.equal(okv(checkPostalCode('India', '201301')), '201301');
  for (const z of ['20130', '2013011', '012345', 'ABCDEF']) err(checkPostalCode('India', z), 'zip');
  okv(checkPostalCode('United States', '94107')); okv(checkPostalCode('United States', '94107-1234'));
  for (const z of ['9410', '941071234', 'ABCDE']) err(checkPostalCode('United States', z), 'zip');
  assert.equal(okv(checkPostalCode('United Kingdom', 'sw1a 1aa')), 'SW1A 1AA'); err(checkPostalCode('United Kingdom', '12345'), 'zip');
  assert.equal(okv(checkPostalCode('Canada', 'k1a 0b1')), 'K1A 0B1'); err(checkPostalCode('Canada', '12345'), 'zip');
  okv(checkPostalCode('Germany', '10115')); okv(checkPostalCode('Netherlands', '1012 AB'));
  for (const z of ['', ' ', '1', '12345678901', '12<3>', 'a;b']) err(checkPostalCode('Germany', z), 'zip');
  err(checkPostalCode('India', undefined), 'zip'); err(checkPostalCode('India', 201301), 'zip');
});

test('legal entity, country and the optional address lines', () => {
  for (const e of LEGAL_ENTITIES) okv(checkLegalEntity(e));
  err(checkLegalEntity(''), 'legalEntity'); err(checkLegalEntity('Dragon Holdings'), 'legalEntity');
  okv(checkBusinessCountry('India')); okv(checkBusinessCountry('Other'));
  err(checkBusinessCountry(''), 'country'); err(checkBusinessCountry('Atlantis'), 'country'); err(checkBusinessCountry({}), 'country');

  assert.equal(okv(checkStreet('')), ''); assert.equal(okv(checkStreet(undefined)), '');
  assert.equal(okv(checkStreet(' 500  Market Street, Suite 400 ')), '500 Market Street, Suite 400');
  err(checkStreet('x'.repeat(201)), 'address'); err(checkStreet('<script>'), 'address');
  assert.equal(okv(checkCity('San Francisco')), 'San Francisco'); okv(checkCity('Saint-Étienne')); okv(checkCity("Coeur d'Alene"));
  err(checkCity('City;DROP'), 'city'); err(checkCity('c'.repeat(81)), 'city');
  okv(checkState('California')); err(checkState('<x>'), 'state');
  okv(checkTaxId('12-3456789')); okv(checkTaxId('09AAAAA0000A1Z5')); assert.equal(okv(checkTaxId('')), '');
  err(checkTaxId('ab'), 'taxId'); err(checkTaxId('x'.repeat(31)), 'taxId'); err(checkTaxId('12$3456'), 'taxId');
});

test('whole step 5: only the legal entity, country and postal code are required', () => {
  const min = { legalEntity: 'LLC', country: 'India', zip: '201301' };
  assert.deepEqual(okv(validateBusiness(min)), { legalEntity: 'LLC', country: 'India', zip: '201301', address: '', city: '', state: '', taxId: '' });
  err(validateBusiness({ ...min, zip: '' }), 'zip');
  err(validateBusiness({ ...min, zip: '2013' }), 'zip');
  err(validateBusiness({ ...min, country: 'Atlantis' }), 'country');
  err(validateBusiness({ ...min, legalEntity: undefined }), 'legalEntity');
  err(validateBusiness({ ...min, taxId: '$$$$' }), 'taxId');
});

// ── the real handlers ──
const res = () => { const r: any = { statusCode: 200, body: undefined }; r.status = (c: number) => { r.statusCode = c; return r; }; r.json = (b: any) => { r.body = b; return r; }; r.setHeader = () => r; return r; };
const GOOD = { name: 'Jordan Blake', jobTitle: 'VP of Sales', email: 'jordan@acme.com', password: 'Tulip7Harbor', phone: '9812345670', countryIso: 'IN', acceptedTerms: true };
const chain = (v: any) => ({ select: () => Promise.resolve(v), then: (a: any, b: any) => Promise.resolve(v).then(a, b) });

test('POST /register refuses each bad field with a 400 naming it, before touching the database', async (t) => {
  const findOne = mock.method(User, 'findOne', () => { throw new Error('the database must not be reached'); });
  t.after(() => mock.restoreAll());
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ name: '' }, 'name'], [{ name: 'Bob123' }, 'name'], [{ jobTitle: '' }, 'jobTitle'], [{ email: 'nope' }, 'email'], [{ email: { $ne: '' } }, 'email'],
    [{ password: 'short1' }, 'password'], [{ password: 'allletters' }, 'password'], [{ password: { $ne: '' } }, 'password'],
    [{ acceptedTerms: false }, 'acceptedTerms'], [{ acceptedTerms: undefined }, 'acceptedTerms'],
    [{ phone: '123' }, 'phone'], [{ phone: '98765abcde' }, 'phone'], [{ countryIso: 'ZZ' }, 'phone'], [{ countryIso: undefined }, 'phone'],
  ];
  for (const [patch, field] of cases) {
    const r = res();
    await register({ body: { ...GOOD, ...patch } } as any, r);
    assert.equal(r.statusCode, 400, JSON.stringify(patch)); assert.equal(r.body.field, field, JSON.stringify(patch));
  }
  const r = res(); await register({ body: undefined } as any, r); assert.equal(r.statusCode, 400);
  assert.equal(findOne.mock.callCount(), 0);
});

test('POST /register: an email that already belongs to an owner OR an invited team member is refused with the same 409', async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(User, 'findOne', () => chain({ _id: 'u1' }));
  mock.method(TeamMember, 'findOne', () => chain(null));
  let r = res(); await register({ body: GOOD } as any, r);
  assert.equal(r.statusCode, 409); assert.equal(r.body.field, 'email');

  mock.restoreAll();
  mock.method(User, 'findOne', () => chain(null));
  const member = mock.method(TeamMember, 'findOne', () => chain({ _id: 'm1' }));
  r = res(); await register({ body: { ...GOOD, email: '  Jordan@ACME.com ' } } as any, r);
  assert.equal(r.statusCode, 409);
  assert.deepEqual((member.mock.calls[0].arguments[0] as any).email, 'jordan@acme.com', 'looked up in its normalised form');
});

// What the account already has stored (company / business) — read before validating, so an older value can be saved again unchanged.
let stored: any = {};
const storedLookup = () => mock.method(User, 'findById', () => ({ select: () => ({ lean: async () => stored }) }));

test('company and business steps return 400 with the field, and store only the cleaned values', async (t) => {
  t.after(() => mock.restoreAll());
  stored = {};
  storedLookup();
  let r = res(); await saveCompany({ body: { companyName: 'A', industry: 'IT / SaaS', size: '11-50' } } as any, r);
  assert.equal(r.statusCode, 400); assert.equal(r.body.field, 'companyName');
  r = res(); await saveCompany({ body: { companyName: 'Acme', industry: 'Space Mining', size: '11-50' } } as any, r);
  assert.equal(r.body.field, 'industry');
  r = res(); await saveBusiness({ body: { legalEntity: 'LLC', country: 'India', zip: 'abc' } } as any, r);
  assert.equal(r.statusCode, 400); assert.equal(r.body.field, 'zip');

  const upd = mock.method(User, 'findByIdAndUpdate', async (_id: any, update: any) => ({ _id: 'u1', company: update.company, name: 'J', email: 'j@a.com', onboardingComplete: true }));
  r = res(); await saveCompany({ workspaceId: 'u1', body: { companyName: '  Acme   Corp ', website: 'acme.com', industry: 'IT / SaaS', size: '11-50', isAdmin: true } } as any, r);
  assert.equal(r.statusCode, 200);
  assert.deepEqual((upd.mock.calls[0].arguments[1] as any).company, { name: 'Acme Corp', website: 'https://acme.com', industry: 'IT / SaaS', size: '11-50' });
  r = res(); await saveBusiness({ workspaceId: 'u1', body: { legalEntity: 'LLC', country: 'United Kingdom', zip: 'sw1a 1aa', city: ' London ', evil: 1 } } as any, r);
  assert.equal(r.statusCode, 200);
  assert.deepEqual((upd.mock.calls[1].arguments[1] as any).business, { legalEntity: 'LLC', country: 'United Kingdom', zip: 'SW1A 1AA', address: '', city: 'London', state: '', taxId: '' });
});

test('verify-otp needs a text email and a 6-digit code; reset and change password enforce the sign-up password rules', async () => {
  for (const body of [{ email: 'a@b.com', otp: '12345' }, { email: 'a@b.com', otp: 'abcdef' }, { email: 'a@b.com', otp: 123456 }, { email: { $ne: '' }, otp: '123456' }]) {
    const r = res(); await verifyOtp({ body } as any, r); assert.equal(r.statusCode, 400, JSON.stringify(body));
  }
  let r = res(); await resetPassword({ body: { email: 'a@b.com', otp: '123456', newPassword: 'weak' } } as any, r);
  assert.equal(r.statusCode, 400); assert.equal(r.body.field, 'newPassword');
  r = res(); await resetPassword({ body: { email: 'a@b.com', otp: '123456', newPassword: 'noDigitsHere' } } as any, r);
  assert.equal(r.statusCode, 400);
  r = res(); await changePassword({ body: { currentPassword: 'OldPass1x', newPassword: 'weak' }, userId: 'u1', accountType: 'owner' } as any, r);
  assert.equal(r.statusCode, 400); assert.equal(r.body.field, 'newPassword');
  r = res(); await changePassword({ body: { currentPassword: { $ne: '' }, newPassword: 'GoodPass1x' }, userId: 'u1', accountType: 'owner' } as any, r);
  assert.equal(r.statusCode, 400);
});

test('an account that predates the lists can save again with its old industry / size / entity / country, but cannot pick a NEW unlisted one', async (t) => {
  t.after(() => mock.restoreAll());
  stored = { company: { industry: 'Space Mining', size: '5000' }, business: { legalEntity: 'Dragon Holdings', country: 'Atlantis' } };
  storedLookup();
  const upd = mock.method(User, 'findByIdAndUpdate', async (_id: any, update: any) => ({ _id: 'u1', company: update.company, name: 'J', email: 'j@a.com', onboardingComplete: true }));

  // the stored values pass unchanged
  let r = res(); await saveCompany({ workspaceId: 'u1', body: { companyName: 'Acme', industry: 'Space Mining', size: '5000' } } as any, r);
  assert.equal(r.statusCode, 200);
  r = res(); await saveBusiness({ workspaceId: 'u1', body: { legalEntity: 'Dragon Holdings', country: 'Atlantis', zip: '12345' } } as any, r);
  assert.equal(r.statusCode, 200);
  assert.equal(upd.mock.callCount(), 2);

  // a different unlisted value does not
  r = res(); await saveCompany({ workspaceId: 'u1', body: { companyName: 'Acme', industry: 'Lunar Farming', size: '5000' } } as any, r);
  assert.equal(r.statusCode, 400); assert.equal(r.body.field, 'industry');
  r = res(); await saveBusiness({ workspaceId: 'u1', body: { legalEntity: 'LLC', country: 'Narnia', zip: '12345' } } as any, r);
  assert.equal(r.statusCode, 400); assert.equal(r.body.field, 'country');

  // listed values always work, whatever is stored; an empty value is never "kept"
  r = res(); await saveCompany({ workspaceId: 'u1', body: { companyName: 'Acme', industry: 'IT / SaaS', size: '11-50' } } as any, r);
  assert.equal(r.statusCode, 200);
  stored = {};
  r = res(); await saveCompany({ workspaceId: 'u1', body: { companyName: 'Acme', industry: '', size: '11-50' } } as any, r);
  assert.equal(r.statusCode, 400);
  assert.equal(checkIndustry('X', undefined).error !== undefined, true);
  assert.equal(checkIndustry('X', 'X').error, undefined);
  assert.equal(checkIndustry('X', 42).error !== undefined, true);
});
