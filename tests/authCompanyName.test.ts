import test from 'node:test';
import assert from 'node:assert/strict';
import User from '../src/models/User';
import TeamMember from '../src/models/TeamMember';
import { getMe } from '../src/controllers/auth';

// The frontend builds the prefilled WhatsApp messages ("... at {Company}", "Team {Company}") from the
// signed-in user's company name. Team members don't own a company, so /auth/me must hand them their
// workspace owner's company name.

const chain = (result: any) => {
  const q: any = { select: () => q, populate: () => q, then: (ok: any, bad: any) => Promise.resolve(result).then(ok, bad) };
  return q;
};
const fakeRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return res;
};

test('GET /auth/me gives a team member the workspace owner\'s company name', async () => {
  const origMember = (TeamMember as any).findById;
  const origUser = (User as any).findById;
  (TeamMember as any).findById = () => chain({
    _id: 'm1', name: 'Ravi', email: 'ravi@acme.test', role: { name: 'Sales' }, firstLogin: false,
    permissions: {}, isEmployee: false, status: 'active', invitedBy: 'o1',
  });
  (User as any).findById = () => chain({ _id: 'o1', accountManagerId: null, company: { name: 'Acme Corp' } });
  try {
    const res = fakeRes();
    await getMe({ userId: 'm1', accountType: 'member' } as any, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.user.companyName, 'Acme Corp');
    assert.equal(res.body.user.accountType, 'member');
  } finally {
    (TeamMember as any).findById = origMember;
    (User as any).findById = origUser;
  }
});

test('GET /auth/me falls back to an empty company name instead of failing when the owner has none', async () => {
  const origMember = (TeamMember as any).findById;
  const origUser = (User as any).findById;
  (TeamMember as any).findById = () => chain({ _id: 'm1', name: 'Ravi', email: 'r@x.test', role: {}, permissions: {}, status: 'active', invitedBy: 'o1' });
  (User as any).findById = () => chain({ _id: 'o1', accountManagerId: null });
  try {
    const res = fakeRes();
    await getMe({ userId: 'm1', accountType: 'member' } as any, res);
    assert.equal(res.body.user.companyName, '');
  } finally {
    (TeamMember as any).findById = origMember;
    (User as any).findById = origUser;
  }
});
