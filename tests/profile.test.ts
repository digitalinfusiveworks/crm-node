import test from 'node:test';
import assert from 'node:assert/strict';
import User from '../src/models/User';
import TeamMember from '../src/models/TeamMember';
import { getProfile, updateProfile } from '../src/controllers/profile';
import { parseStoredPhone } from '../src/utils/phone';

// ─── helpers ─────────────────────────────────────────────────────────────────
const chain = (result: any) => {
  const q: any = {
    select: () => q,
    populate: () => q,
    lean: () => q,
    then: (ok: any, bad: any) => Promise.resolve(result).then(ok, bad),
  };
  return q;
};
const fakeRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return res;
};

/** Temporarily replace static model methods; always restored. */
async function withStubs(stubs: Array<[any, string, any]>, fn: () => Promise<void>) {
  const originals = stubs.map(([model, key]) => model[key]);
  stubs.forEach(([model, key, impl]) => { model[key] = impl; });
  try { await fn(); } finally { stubs.forEach(([model, key], i) => { model[key] = originals[i]; }); }
}

// ─── parseStoredPhone ────────────────────────────────────────────────────────
test('parseStoredPhone splits the canonical "+dial digits" format', () => {
  assert.deepEqual(parseStoredPhone('+91 9876543210'), { countryIso: 'IN', national: '9876543210' });
});

test('parseStoredPhone: a stored country wins for a shared dial code, otherwise a sensible default', () => {
  assert.equal(parseStoredPhone('+1 4155550123', 'CA').countryIso, 'CA');
  assert.equal(parseStoredPhone('+1 4155550123').countryIso, 'US');
  assert.equal(parseStoredPhone('+7 9123456789').countryIso, 'RU');
});

test('parseStoredPhone ignores a stored country that does not match the number', () => {
  // Number says +91 but the saved ISO says US: trust the number.
  assert.equal(parseStoredPhone('+91 9876543210', 'US').countryIso, 'IN');
});

test('parseStoredPhone handles legacy formats without a space', () => {
  assert.deepEqual(parseStoredPhone('+919876543210'), { countryIso: 'IN', national: '9876543210' });
  assert.deepEqual(parseStoredPhone('971501234567'), { countryIso: 'AE', national: '501234567' });
});

test('parseStoredPhone never throws on empty or odd values', () => {
  assert.deepEqual(parseStoredPhone(undefined), { countryIso: null, national: '' });
  assert.deepEqual(parseStoredPhone(''), { countryIso: null, national: '' });
  assert.deepEqual(parseStoredPhone(12345 as any), { countryIso: null, national: '' });
  const odd = parseStoredPhone('call me maybe 123');
  assert.equal(odd.countryIso, null);
  assert.equal(odd.national, '123');
});

// ─── GET /auth/profile ───────────────────────────────────────────────────────
const ownerDoc = {
  _id: 'o1', name: 'Tushar', jobTitle: 'Founder', email: 'tushar@acme.test',
  phone: '+91 9876543210', phoneCountryIso: 'IN', isVerified: true,
  company: { name: 'Acme', website: 'https://acme.test', industry: 'IT / SaaS', size: '11-50' },
  business: { legalEntity: 'LLC', taxId: '29ABCDE1234F1Z5', country: 'India', zip: '201301', address: '1 Main St', city: 'Noida', state: 'UP' },
  selectedModules: ['crm_sales', 'finance'],
  referral: { code: 'FRIEND10', status: 'attributed', partnerCode: 'SECRET-PARTNER' },
  createdAt: new Date('2026-01-05T00:00:00Z'),
};

test('GET /auth/profile gives an owner every registration field, including chosen modules', async () => {
  await withStubs([[User, 'findById', () => chain(ownerDoc)]], async () => {
    const res = fakeRes();
    await getProfile({ userId: 'o1', accountType: 'owner' } as any, res);
    assert.equal(res.statusCode, 200);
    const p = res.body.profile;
    assert.equal(p.accountType, 'owner');
    assert.equal(p.canEditWorkspace, true);
    assert.deepEqual(
      { n: p.personal.name, j: p.personal.jobTitle, e: p.personal.email, iso: p.personal.phoneCountryIso, num: p.personal.phoneNumber, v: p.personal.isVerified },
      { n: 'Tushar', j: 'Founder', e: 'tushar@acme.test', iso: 'IN', num: '9876543210', v: true },
    );
    assert.deepEqual(p.company, { name: 'Acme', website: 'https://acme.test', industry: 'IT / SaaS', size: '11-50' });
    assert.equal(p.business.legalEntity, 'LLC');
    assert.equal(p.business.zip, '201301');
    assert.deepEqual(p.selectedModules, ['crm_sales', 'finance']);
    assert.equal(p.referralCode, 'FRIEND10');
  });
});

test('GET /auth/profile does not leak internal referral attribution details', async () => {
  await withStubs([[User, 'findById', () => chain(ownerDoc)]], async () => {
    const res = fakeRes();
    await getProfile({ userId: 'o1', accountType: 'owner' } as any, res);
    const json = JSON.stringify(res.body);
    assert.ok(!json.includes('SECRET-PARTNER'));
    assert.ok(!json.includes('partnerCode'));
    assert.ok(!json.includes('password'));
    assert.ok(!json.includes('otp'));
  });
});

test('GET /auth/profile returns empty strings (not undefined) for an owner who skipped optional fields', async () => {
  const sparse = { _id: 'o2', name: 'A', jobTitle: 'B', email: 'a@b.test', isVerified: true };
  await withStubs([[User, 'findById', () => chain(sparse)]], async () => {
    const res = fakeRes();
    await getProfile({ userId: 'o2', accountType: 'owner' } as any, res);
    const p = res.body.profile;
    assert.equal(p.company.website, '');
    assert.equal(p.business.taxId, '');
    assert.deepEqual(p.selectedModules, []);
    assert.equal(p.referralCode, null);
    assert.equal(p.personal.phoneNumber, '');
    assert.equal(p.personal.phoneCountryIso, null);
  });
});

test('GET /auth/profile 404s when the owner no longer exists', async () => {
  await withStubs([[User, 'findById', () => chain(null)]], async () => {
    const res = fakeRes();
    await getProfile({ userId: 'gone', accountType: 'owner' } as any, res);
    assert.equal(res.statusCode, 404);
  });
});

test('GET /auth/profile gives a team member their HR record and company NAME only', async () => {
  const member = {
    _id: 'm1', name: 'Ravi', email: 'ravi@acme.test', status: 'active', isEmployee: true,
    role: { name: 'Sales Lead', accessLevel: 'Manager' },
    department: { name: 'Sales' }, designation: { name: 'Account Exec' }, location: { name: 'Noida' },
    employeeCode: 'EMP-000007', employmentType: 'Full-Time',
    joiningDate: new Date('2026-02-01T00:00:00Z'), reportingManager: { name: 'Tushar' },
    invitedBy: 'o1', createdAt: new Date('2026-02-01T00:00:00Z'),
  };
  await withStubs(
    [
      [TeamMember, 'findById', () => chain(member)],
      [User, 'findById', () => chain({ _id: 'o1', company: { name: 'Acme', industry: 'IT / SaaS' } })],
    ],
    async () => {
      const res = fakeRes();
      await getProfile({ userId: 'm1', accountType: 'member' } as any, res);
      assert.equal(res.statusCode, 200);
      const p = res.body.profile;
      assert.equal(p.accountType, 'member');
      assert.equal(p.canEditWorkspace, false);
      assert.equal(p.work.roleName, 'Sales Lead');
      assert.equal(p.work.department, 'Sales');
      assert.equal(p.work.designation, 'Account Exec');
      assert.equal(p.work.reportingManager, 'Tushar');
      assert.equal(p.work.employeeCode, 'EMP-000007');
      assert.deepEqual(p.company, { name: 'Acme' });
      // The owner's legal/tax/module data must never reach a member.
      assert.equal(p.business, undefined);
      assert.equal(p.selectedModules, undefined);
      assert.equal(p.referralCode, undefined);
    },
  );
});

test('GET /auth/profile tolerates a member with no HR fields assigned yet', async () => {
  const bare = { _id: 'm2', name: 'New', email: 'n@acme.test', status: 'pending', role: null, invitedBy: 'o1' };
  await withStubs(
    [[TeamMember, 'findById', () => chain(bare)], [User, 'findById', () => chain(null)]],
    async () => {
      const res = fakeRes();
      await getProfile({ userId: 'm2', accountType: 'member' } as any, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.profile.work.department, '');
      assert.equal(res.body.profile.work.roleName, '');
      assert.equal(res.body.profile.company.name, '');
    },
  );
});

// ─── PUT /auth/profile ───────────────────────────────────────────────────────
test('PUT /auth/profile (owner) saves name, job title and a validated, formatted phone', async () => {
  let captured: any;
  const updated = { ...ownerDoc, name: 'Tushar K', jobTitle: 'CEO', phone: '+91 9123456780', phoneCountryIso: 'IN' };
  await withStubs([[User, 'findByIdAndUpdate', (id: any, update: any, opts: any) => { captured = { id, update, opts }; return Promise.resolve(updated); }]], async () => {
    const res = fakeRes();
    await updateProfile({
      userId: 'o1', accountType: 'owner',
      body: { name: '  Tushar K  ', jobTitle: 'CEO', phone: '9123456780', countryIso: 'in' },
    } as any, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(captured.update, { $set: { name: 'Tushar K', jobTitle: 'CEO', phone: '+91 9123456780', phoneCountryIso: 'IN' } });
    assert.equal(captured.id, 'o1');
    assert.equal(captured.opts.runValidators, true);
    assert.equal(res.body.personal.phoneNumber, '9123456780');
    assert.equal(res.body.personal.phoneCountryIso, 'IN');
  });
});

test('PUT /auth/profile (owner) only touches the fields that were sent', async () => {
  let captured: any;
  await withStubs([[User, 'findByIdAndUpdate', (_id: any, update: any) => { captured = update; return Promise.resolve(ownerDoc); }]], async () => {
    const res = fakeRes();
    await updateProfile({ userId: 'o1', accountType: 'owner', body: { jobTitle: 'Director' } } as any, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(captured, { $set: { jobTitle: 'Director' } });
  });
});

test('PUT /auth/profile (owner) rejects a phone that is the wrong length for its country, without writing', async () => {
  let wrote = false;
  await withStubs([[User, 'findByIdAndUpdate', () => { wrote = true; return Promise.resolve(ownerDoc); }]], async () => {
    const res = fakeRes();
    await updateProfile({ userId: 'o1', accountType: 'owner', body: { phone: '12345', countryIso: 'IN' } } as any, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /10 digits/);
    assert.equal(wrote, false);
  });
});

test('PUT /auth/profile (owner) rejects a phone sent without its country', async () => {
  let wrote = false;
  await withStubs([[User, 'findByIdAndUpdate', () => { wrote = true; return Promise.resolve(ownerDoc); }]], async () => {
    const res = fakeRes();
    await updateProfile({ userId: 'o1', accountType: 'owner', body: { phone: '9876543210' } } as any, res);
    assert.equal(res.statusCode, 400);
    assert.equal(wrote, false);
  });
});

test('PUT /auth/profile rejects blank, over-long and non-string names', async () => {
  let wrote = false;
  await withStubs([[User, 'findByIdAndUpdate', () => { wrote = true; return Promise.resolve(ownerDoc); }]], async () => {
    for (const bad of ['   ', 'x'.repeat(101), { $gt: '' }, 42]) {
      const res = fakeRes();
      await updateProfile({ userId: 'o1', accountType: 'owner', body: { name: bad } } as any, res);
      assert.equal(res.statusCode, 400, `name ${JSON.stringify(bad)} should be rejected`);
    }
    assert.equal(wrote, false);
  });
});

test('PUT /auth/profile rejects a blank job title (it is required at signup)', async () => {
  await withStubs([[User, 'findByIdAndUpdate', () => Promise.resolve(ownerDoc)]], async () => {
    const res = fakeRes();
    await updateProfile({ userId: 'o1', accountType: 'owner', body: { jobTitle: '' } } as any, res);
    assert.equal(res.statusCode, 400);
  });
});

test('PUT /auth/profile with nothing to change is a 400, not a silent no-op', async () => {
  const res = fakeRes();
  await updateProfile({ userId: 'o1', accountType: 'owner', body: {} } as any, res);
  assert.equal(res.statusCode, 400);
  const res2 = fakeRes();
  await updateProfile({ userId: 'o1', accountType: 'owner', body: undefined } as any, res2);
  assert.equal(res2.statusCode, 400);
});

test('PUT /auth/profile never lets a body override email or password', async () => {
  let captured: any;
  await withStubs([[User, 'findByIdAndUpdate', (_i: any, update: any) => { captured = update; return Promise.resolve(ownerDoc); }]], async () => {
    const res = fakeRes();
    await updateProfile({
      userId: 'o1', accountType: 'owner',
      body: { name: 'Ok', email: 'attacker@evil.test', password: 'hunter2hunter2', isVerified: false, selectedModules: ['x'] },
    } as any, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(captured.$set), ['name']);
  });
});

test('PUT /auth/profile (member) lets a member change their own name', async () => {
  let captured: any;
  await withStubs([[TeamMember, 'findByIdAndUpdate', (id: any, update: any) => { captured = { id, update }; return Promise.resolve({ name: 'Ravi K', email: 'ravi@acme.test' }); }]], async () => {
    const res = fakeRes();
    await updateProfile({ userId: 'm1', accountType: 'member', body: { name: ' Ravi K ' } } as any, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(captured, { id: 'm1', update: { $set: { name: 'Ravi K' } } });
    assert.equal(res.body.personal.name, 'Ravi K');
  });
});

test('PUT /auth/profile (member) refuses job title / phone: those are managed by the admin', async () => {
  let wrote = false;
  await withStubs([[TeamMember, 'findByIdAndUpdate', () => { wrote = true; return Promise.resolve({}); }]], async () => {
    for (const body of [{ name: 'Ravi', jobTitle: 'CEO' }, { phone: '9876543210', countryIso: 'IN' }]) {
      const res = fakeRes();
      await updateProfile({ userId: 'm1', accountType: 'member', body } as any, res);
      assert.equal(res.statusCode, 400);
    }
    assert.equal(wrote, false);
  });
});
