import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import PlatformBillingProfile from '../src/models/PlatformBillingProfile';
import BillingAuditLog from '../src/models/BillingAuditLog';
import { checkSellerProfile } from '../src/utils/sellerProfileValidation';
import { saUpdateSellerProfile } from '../src/controllers/superadminBilling';

const GOOD = { legalName: 'KeywordsFly Pvt Ltd', gstin: '06ABCDE1234F1Z5', pan: 'ABCDE1234F', address: 'Plot 210, Krishna Nagar', city: 'Yamuna Nagar', state: 'Haryana', stateCode: '06', postalCode: '135001', country: 'India', sacCode: '998314', signatoryName: 'Tushar', invoicePrefix: 'KF', creditNotePrefix: 'KFCN' };
const problem = (p: any) => checkSellerProfile({ ...GOOD, ...p }).problem;

test('a complete, consistent profile passes and comes back cleaned', () => {
  const r = checkSellerProfile({ ...GOOD, gstin: ' 06abcde1234f1z5 ', pan: 'abcde1234f', stateCode: '6' });
  assert.equal(r.problem, undefined);
  assert.equal(r.values.gstin, '06ABCDE1234F1Z5'); assert.equal(r.values.pan, 'ABCDE1234F'); assert.equal(r.values.stateCode, '06');
});

test('the State code box takes the 2-digit GST code, not the state name (the bug seen in the form)', () => {
  const p = problem({ stateCode: 'Haryana', gstin: '', pan: '' });
  assert.equal(p?.field, 'stateCode');
  assert.match(p!.message, /for Haryana it is 06/);
  assert.match(problem({ stateCode: 'Uttar Pradesh', gstin: '', pan: '' })!.message, /09/);
  assert.match(problem({ stateCode: 'Atlantis', gstin: '', pan: '' })!.message, /2-digit GST state code/);
  for (const bad of ['00', '39', '5x', '123', '40']) assert.equal(problem({ stateCode: bad, gstin: '', pan: '' })?.field, 'stateCode', bad);
  for (const good of ['01', '06', '09', '27', '38', '97', '99']) assert.equal(problem({ stateCode: good, gstin: '', pan: '', state: '' }), undefined, good);
});

test('the state code must agree with the GSTIN and with the state name', () => {
  assert.match(problem({ stateCode: '09' })!.message, /doesn't match the GSTIN, which starts with 06/);
  assert.equal(problem({ state: 'Delhi' })?.field, 'state');                    // Delhi is 07, the code says 06
  assert.equal(problem({ state: 'Some Unlisted Place' }), undefined);
  assert.equal(checkSellerProfile({ ...GOOD, stateCode: '' }).values.stateCode, '06', 'taken from the GSTIN when blank');
});

test('GSTIN and PAN: right shape, and the GSTIN contains the PAN', () => {
  for (const g of ['123', '06ABCDE1234F1Z', '06abcde1234f1y5', '0AABCDE1234F1Z5']) assert.equal(problem({ gstin: g })?.field, 'gstin', g);
  assert.equal(problem({ pan: 'ABCDE12345' })?.field, 'pan');
  assert.equal(problem({ pan: 'ABCD1234FF' })?.field, 'pan');
  const mismatch = problem({ pan: 'ZZZZZ9999Z' });
  assert.equal(mismatch?.field, 'gstin'); assert.match(mismatch!.message, /contains the PAN/);
});

test('PIN, SAC, LUT, prefixes, email, phone and CIN', () => {
  for (const z of ['13500', '1350011', '035001', 'ABC123']) assert.equal(problem({ postalCode: z })?.field, 'postalCode', z);
  assert.equal(problem({ postalCode: '12345', country: 'Germany' }), undefined, 'the PIN rule is India only');
  for (const s of ['12', '123456789', '99a314']) assert.equal(problem({ sacCode: s })?.field, 'sacCode', s);
  assert.equal(problem({ sacCode: '123456' }), undefined);
  assert.equal(problem({ lutFy: '2026' })?.field, 'lutFy'); assert.equal(problem({ lutFy: '2026-27' }), undefined);
  assert.equal(problem({ invoicePrefix: 'TOOLONGX' })?.field, 'invoicePrefix'); assert.equal(problem({ invoicePrefix: 'K/F' })?.field, 'invoicePrefix');
  assert.equal(problem({ creditNotePrefix: 'a b' })?.field, 'creditNotePrefix');
  assert.equal(problem({ supportEmail: 'nope' })?.field, 'supportEmail'); assert.equal(problem({ supportEmail: 'tusharkumar8008@gmail.com' }), undefined);
  assert.equal(problem({ supportPhone: 'call me' })?.field, 'supportPhone'); assert.equal(problem({ supportPhone: '09467808008' }), undefined); assert.equal(problem({ supportPhone: '+91 94678 08008' }), undefined);
  assert.equal(problem({ cin: 'bad' })?.field, 'cin'); assert.equal(problem({ cin: 'U12345MH2020PTC123456' }), undefined);
});

test('names and addresses: sane length, no markup; empty is allowed (half-finished profile)', () => {
  assert.equal(problem({ legalName: '<b>x</b>' })?.field, 'legalName');
  assert.equal(problem({ signatoryName: 'x' })?.field, 'signatoryName');
  assert.equal(problem({ address: 'a'.repeat(201) })?.field, 'address');
  assert.equal(problem({ city: '<x>' })?.field, 'city');
  assert.equal(checkSellerProfile({}).problem, undefined);
  assert.equal(checkSellerProfile({ country: 'India' }).problem, undefined);
});

// ── the real handler: nothing is saved when something is wrong ──
function fakeProfile(start: Record<string, any>) {
  const doc: any = { ...start, save: mock.fn(async () => doc) };
  doc.toObject = () => { const { save, toObject, ...rest } = doc; return { ...rest }; };
  return doc;
}
const res = () => { const r: any = { statusCode: 200, body: undefined }; r.status = (c: number) => { r.statusCode = c; return r; }; r.json = (b: any) => { r.body = b; return r; }; return r; };
const req = (body: any) => ({ body, userId: 'sa1', user: { _id: 'sa1', email: 'admin@keywordsfly.com' } }) as any;

test('PUT seller-profile: the form from the screenshot (GSTIN/PAN empty, state code "Haryana") is refused and not saved', async (t) => {
  t.after(() => mock.restoreAll());
  const doc = fakeProfile({ key: 'default', country: 'India' });
  mock.method(PlatformBillingProfile, 'findOne', async () => doc);
  mock.method(BillingAuditLog, 'create', async () => ({}));
  const r = res();
  await saUpdateSellerProfile(req({ legalName: 'keywordsfly pvt ltd', address: 'plot no 210 krishna nagar , yamuna nagar', city: 'yamuna nagar', state: 'Haryana', stateCode: 'Haryana', postalCode: '135001', sacCode: '123456', signatoryName: 'tushar', gstin: '', pan: '' }), r);
  assert.equal(r.statusCode, 400); assert.equal(r.body.field, 'stateCode'); assert.match(r.body.message, /06/);
  assert.equal(doc.save.mock.callCount(), 0, 'nothing saved');
});

test('PUT seller-profile: a correct profile saves, cleaned, and invoices are no longer on hold', async (t) => {
  t.after(() => mock.restoreAll());
  const doc = fakeProfile({ key: 'default', country: 'India' });
  mock.method(PlatformBillingProfile, 'findOne', async () => doc);
  mock.method(BillingAuditLog, 'create', async () => ({}));
  const r = res();
  await saUpdateSellerProfile(req({ ...GOOD, gstin: '06abcde1234f1z5', pan: 'abcde1234f', stateCode: '6' }), r);
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(doc.save.mock.callCount(), 1);
  assert.equal(doc.gstin, '06ABCDE1234F1Z5'); assert.equal(doc.stateCode, '06'); assert.equal(doc.legalName, 'KeywordsFly Pvt Ltd');
  assert.deepEqual(r.body.missing, []);
});

test('PUT seller-profile: a half-finished profile can still be saved (invoices stay on hold)', async (t) => {
  t.after(() => mock.restoreAll());
  const doc = fakeProfile({ key: 'default', country: 'India' });
  mock.method(PlatformBillingProfile, 'findOne', async () => doc);
  mock.method(BillingAuditLog, 'create', async () => ({}));
  const r = res();
  await saUpdateSellerProfile(req({ legalName: 'KeywordsFly Pvt Ltd', city: 'Yamuna Nagar' }), r);
  assert.equal(r.statusCode, 200); assert.equal(doc.save.mock.callCount(), 1);
  assert.ok(r.body.missing.includes('gstin') && !r.body.missing.includes('pan')) // GSTIN still needed; PAN is optional;
});
