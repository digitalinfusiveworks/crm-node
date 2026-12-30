/** "Converted" is set only by converting a lead, never typed or picked. */
import { createLead, updateLead, bulkUpdate } from '../../src/controllers/leads';
import Lead from '../../src/models/Lead';
import User from '../../src/models/User';

const res = () => {
  const r: any = {};
  r.status = jest.fn().mockReturnValue(r);
  r.json = jest.fn().mockReturnValue(r);
  return r;
};
const req = (body: Record<string, unknown>) =>
  ({ body, params: { id: 'a'.repeat(24) }, workspaceId: 'b'.repeat(24), userId: 'b'.repeat(24), accountType: 'owner' }) as any;
const message = 'Use "Convert to deal" to mark a lead as Converted';

afterEach(() => jest.restoreAllMocks());

it('refuses a new lead marked Converted', async () => {
  const create = jest.spyOn(Lead, 'create');
  const out = res();
  await createLead(req({ name: 'Asha', status: 'Converted' }), out);
  expect(out.status).toHaveBeenCalledWith(400);
  expect(out.json).toHaveBeenCalledWith({ message });
  expect(create).not.toHaveBeenCalled();
});

it('refuses changing an unconverted lead to Converted', async () => {
  const lead: any = { status: 'Qualified', convertedToDeal: false, activity: [], save: jest.fn() };
  jest.spyOn(Lead, 'findOne').mockResolvedValue(lead);
  jest.spyOn(User, 'findById').mockReturnValue({ select: () => ({ lean: async () => ({ name: 'Owner' }) }) } as any);
  const out = res();
  await updateLead(req({ status: 'Converted' }), out);
  expect(out.status).toHaveBeenCalledWith(400);
  expect(out.json).toHaveBeenCalledWith({ message });
  expect(lead.save).not.toHaveBeenCalled();
});

it('refuses setting Converted on many leads at once', async () => {
  const find = jest.spyOn(Lead, 'find');
  const out = res();
  await bulkUpdate(req({ leadIds: ['a'.repeat(24)], status: 'Converted' }), out);
  expect(out.status).toHaveBeenCalledWith(400);
  expect(out.json).toHaveBeenCalledWith({ message });
  expect(find).not.toHaveBeenCalled();
});
