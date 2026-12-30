import Deal from '../../src/models/Deal';
import { readBulkIds, bulkUpdate as bulkUpdateLeads, BULK_LIMIT } from '../../src/controllers/leads';
import { bulkDelete, bulkUpdate as bulkUpdateDeals } from '../../src/controllers/deals';

const id = 'a'.repeat(24);
const response = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};
const request = (body: object) => ({ body, workspaceId: 'w1', userId: 'w1', accountType: 'owner' } as any);

afterEach(() => jest.restoreAllMocks());

describe('readBulkIds', () => {
  it('accepts valid ids once each', () => {
    expect(readBulkIds([id, id])).toEqual([id]);
  });
  it('rejects empty, oversized and malformed lists', () => {
    expect(readBulkIds([])).toBeNull();
    expect(readBulkIds('x')).toBeNull();
    expect(readBulkIds([{ $ne: null }])).toBeNull();
    expect(readBulkIds(Array(BULK_LIMIT + 1).fill(id))).toBeNull();
  });
});

describe('bulk handlers', () => {
  it('refuses an unknown lead status', async () => {
    const res = response();
    await bulkUpdateLeads(request({ leadIds: [id], status: 'Nope' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('refuses a deal update with no ids', async () => {
    const res = response();
    await bulkUpdateDeals(request({ dealIds: [], stage: 'won' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('soft deletes only inside the caller workspace', async () => {
    const spy = jest.spyOn(Deal, 'updateMany').mockResolvedValue({ modifiedCount: 1 } as any);
    const res = response();
    await bulkDelete(request({ dealIds: [id] }), res);
    expect(spy.mock.calls[0][0]).toMatchObject({ workspaceId: 'w1', _id: { $in: [id] } });
    expect(spy.mock.calls[0][1]).toMatchObject({ $set: { isDeleted: true } });
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ deletedCount: 1 }));
  });
});
