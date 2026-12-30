import TeamMember from '../../src/models/TeamMember';
import WfhPlace from '../../src/models/WfhPlace';
import WfhPlaceHistory from '../../src/models/WfhPlaceHistory';
import { addPlace, listPlaceHistory, removePlace, reviewPlace } from '../../src/controllers/wfhPlaces';

jest.mock('../../src/services/notificationService', () => ({ __esModule: true, createActivityNotification: jest.fn() }));

const ID = '64b000000000000000000009';
const respond = () => { const res: any = {}; res.status = jest.fn(() => res); res.json = jest.fn(() => res); return res; };
const req = (userId: string, body: object = {}) => ({ userId, workspaceId: 'w1', params: { id: ID }, body, headers: {} }) as any;
const saved = (over = {}) => ({ _id: ID, workspaceId: 'w1', memberId: 'm1', label: 'Home', status: 'pending', save: jest.fn(), deleteOne: jest.fn(), ...over });

let written: any;
beforeEach(() => {
  written = jest.spyOn(WfhPlaceHistory, 'create').mockResolvedValue({} as any);
  jest.spyOn(WfhPlaceHistory, 'exists').mockResolvedValue({ _id: 'h' } as any);
});
afterEach(() => jest.restoreAllMocks());

it('saves a new location as pending, whatever status the caller sends', async () => {
  jest.spyOn(WfhPlace, 'countDocuments').mockResolvedValue(3 as any);
  const create = jest.spyOn(WfhPlace, 'create').mockImplementation((async (d: any) => d) as any);
  const res = respond();
  await addPlace(req('m1', { label: 'Parents', address: 'Ghaziabad', latitude: 28.65, longitude: 77.42, status: 'approved' }), res);
  expect(res.status).toHaveBeenCalledWith(201);
  expect(create.mock.calls[0][0]).toMatchObject({ memberId: 'm1', status: 'pending' });
});

it('refuses a location without an address or with impossible coordinates', async () => {
  for (const body of [{ label: 'x', latitude: 28, longitude: 77 }, { label: 'x', address: 'a', latitude: 99, longitude: 77 }]) {
    const res = respond();
    await addPlace(req('m1', body), res);
    expect(res.status).toHaveBeenCalledWith(400);
  }
});

it('never lets someone approve their own location', async () => {
  const place = saved();
  jest.spyOn(WfhPlace, 'findOne').mockResolvedValue(place as any);
  const res = respond();
  await reviewPlace(req('m1', { approve: true }), res);
  expect(res.status).toHaveBeenCalledWith(403);
  expect(place.save).not.toHaveBeenCalled();
});

it('approves, and needs a reason to reject', async () => {
  const place = saved();
  jest.spyOn(WfhPlace, 'findOne').mockResolvedValue(place as any);
  jest.spyOn(TeamMember, 'findById').mockResolvedValue(null as any);
  const refused = respond();
  await reviewPlace(req('boss', { approve: false }), refused);
  expect(refused.status).toHaveBeenCalledWith(400);
  await reviewPlace(req('boss', { approve: true }), respond());
  expect(place.status).toBe('approved');
});

it('removes only the caller’s own location', async () => {
  const find = jest.spyOn(WfhPlace, 'findOne').mockResolvedValue(null as any);
  const res = respond();
  await removePlace(req('m2'), res);
  expect(res.status).toHaveBeenCalledWith(404);
  expect(find.mock.calls[0][0]).toMatchObject({ memberId: 'm2', workspaceId: 'w1' });
});

it('records who decided, and calls taking back an approval a withdrawal', async () => {
  jest.spyOn(WfhPlace, 'findOne').mockResolvedValue(saved({ status: 'approved' }) as any);
  await reviewPlace(req('boss', { approve: false, note: 'Moved out' }), respond());
  expect(written.mock.calls[0][0]).toMatchObject({ action: 'withdrawn', actorId: 'boss', memberId: 'm1', note: 'Moved out' });
});

it('keeps a history entry when a location is removed', async () => {
  const place = saved();
  jest.spyOn(WfhPlace, 'findOne').mockResolvedValue(place as any);
  await removePlace(req('m1'), respond());
  expect(place.deleteOne).toHaveBeenCalled();
  expect(written.mock.calls[0][0]).toMatchObject({ action: 'removed', actorId: 'm1', label: 'Home' });
});

it('lists history for one person with names', async () => {
  jest.spyOn(WfhPlace, 'find').mockReturnValue({ limit: async () => [] } as any);
  const find = jest.spyOn(WfhPlaceHistory, 'find').mockReturnValue({ sort: () => ({ limit: async () => [
    { _id: 'h1', memberId: ID, actorId: 'w1', label: 'Home', action: 'approved' },
  ] }) } as any);
  jest.spyOn(TeamMember, 'find').mockReturnValue({ select: async () => [{ _id: ID, name: 'Rahul' }] } as any);
  const res = respond();
  await listPlaceHistory({ ...req('boss'), query: { memberId: ID } }, res);
  expect(find.mock.calls[0][0]).toEqual({ workspaceId: 'w1', memberId: ID });
  expect(res.json.mock.calls[0][0].history[0]).toMatchObject({ memberName: 'Rahul', actorName: 'Owner' });
});
