/**
 * Bulk delete of website-form submissions and appointment bookings.
 */
const mockSub = { findOneAndUpdate: jest.fn() };
const mockParent = { findByIdAndUpdate: jest.fn() };

jest.mock('../../../src/models/FormSubmission', () => ({ __esModule: true, default: { findOneAndUpdate: (...a: unknown[]) => mockSub.findOneAndUpdate(...a) } }));
jest.mock('../../../src/models/AppointmentSubmission', () => ({ __esModule: true, default: { findOneAndUpdate: (...a: unknown[]) => mockSub.findOneAndUpdate(...a) } }));
jest.mock('../../../src/models/Form', () => ({ __esModule: true, default: { findByIdAndUpdate: (...a: unknown[]) => mockParent.findByIdAndUpdate(...a) } }));
jest.mock('../../../src/models/AppointmentForm', () => ({ __esModule: true, default: { findByIdAndUpdate: (...a: unknown[]) => mockParent.findByIdAndUpdate(...a) } }));

import { bulkDeleteSubmissions as deleteForms } from '../../../src/controllers/forms';
import { bulkDeleteSubmissions as deleteBookings } from '../../../src/controllers/appointmentForms';

const id = (n: number) => String(n).padStart(24, '0');
const res = () => { const r: any = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };

beforeEach(() => jest.clearAllMocks());

describe.each([
  ['website forms', deleteForms, 'formId'],
  ['appointments', deleteBookings, 'appointmentFormId'],
])('bulk delete: %s', (_name, handler, field) => {
  it('soft-deletes only this workspace\'s rows and lowers each form\'s count once', async () => {
    mockSub.findOneAndUpdate.mockImplementation(async (q: any) => (q._id === id(3) ? null : { [field]: q._id === id(4) ? 'B' : 'A' }));
    const r = res();
    await handler({ workspaceId: 'w1', body: { submissionIds: [id(1), id(2), id(3), id(4), id(1), 'junk'] } } as any, r);

    expect(mockSub.findOneAndUpdate).toHaveBeenCalledTimes(4);
    for (const [q] of mockSub.findOneAndUpdate.mock.calls) expect(q).toMatchObject({ workspaceId: 'w1', isDeleted: { $ne: true } });
    expect(r.json.mock.calls[0][0].deletedIds).toEqual([id(1), id(2), id(4)]);
    expect(mockParent.findByIdAndUpdate.mock.calls).toEqual([
      ['A', { $inc: { 'stats.submissions': -2 } }],
      ['B', { $inc: { 'stats.submissions': -1 } }],
    ]);
  });

  it('rejects an empty, invalid or oversized list', async () => {
    for (const submissionIds of [undefined, [], ['junk'], Array.from({ length: 501 }, (_, i) => id(i + 1))]) {
      const r = res();
      await handler({ workspaceId: 'w1', body: { submissionIds } } as any, r);
      expect(r.status).toHaveBeenCalledWith(400);
    }
    expect(mockSub.findOneAndUpdate).not.toHaveBeenCalled();
  });
});
