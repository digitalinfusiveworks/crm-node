import { createLead } from '../../src/controllers/leads';
import User from '../../src/models/User';
import { isLeadAutoAssignEnabled } from '../../src/services/leadAssignmentService';

jest.mock('../../src/services/leadAssignmentService', () => ({
  __esModule: true, isLeadAutoAssignEnabled: jest.fn(), pickNextAssignee: jest.fn(), getEligibleAssignees: jest.fn(),
}));

const WS = '64b000000000000000000001';
const OTHER = '64b000000000000000000002';
const respond = () => { const res: any = {}; res.status = jest.fn(() => res); res.json = jest.fn(() => res); return res; };
const add = (ownerId: string) => createLead({
  userId: WS, workspaceId: WS, accountType: 'owner', headers: {}, body: { name: 'Asha', ownerId, ownerModel: 'User' },
} as any, respond());

beforeEach(() => {
  jest.spyOn(User, 'exists').mockResolvedValue({ _id: WS } as any);
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

// The switch lookup throws so that nothing after the decision runs.
const switchLookup = () => {
  const lookup = isLeadAutoAssignEnabled as jest.Mock;
  lookup.mockReset().mockRejectedValue(new Error('stop here'));
  return lookup;
};

it('distributes a lead even when the form sends the workspace owner as owner', async () => {
  const lookup = switchLookup();
  await add(WS);
  expect(lookup).toHaveBeenCalledWith(WS);
});

it('keeps the choice when someone else was picked as owner', async () => {
  const lookup = switchLookup();
  jest.spyOn(User, 'findById').mockImplementation(() => { throw new Error('stop here'); });
  await add(OTHER);
  expect(lookup).not.toHaveBeenCalled();
});
