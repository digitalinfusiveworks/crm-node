const findById = jest.fn();
const pickNextAssignee = jest.fn();
const notify = jest.fn();
jest.mock('../../../src/models/User', () => ({ __esModule: true, default: { findById: (...a: any[]) => findById(...a) } }));
jest.mock('../../../src/services/leadAssignmentService', () => ({ pickNextAssignee: (...a: any[]) => pickNextAssignee(...a) }));
jest.mock('../../../src/services/notificationService', () => ({ createActivityNotification: (...a: any[]) => notify(...a) }));

import { autoConvert } from '../../../src/services/leadAutoConvert';

const setting = (enabled: boolean) => findById.mockReturnValue({ select: () => ({ lean: async () => ({ leadAutoConvert: { enabled } }) }) });

beforeEach(() => { jest.clearAllMocks(); });

describe('auto-convert to lead', () => {
  it('does nothing while the switch is off', async () => {
    setting(false);
    const convert = jest.fn();
    await autoConvert('ws', 'Contact Us', convert);
    expect(convert).not.toHaveBeenCalled();
    expect(pickNextAssignee).not.toHaveBeenCalled();
  });

  it('converts and assigns to the next Manager, who is notified', async () => {
    setting(true);
    pickNextAssignee.mockResolvedValue({ _id: 'm1', name: 'Meena' });
    const convert = jest.fn().mockResolvedValue({ _id: 'lead1', name: 'Ravi' });
    await autoConvert('ws', 'Contact Us', convert);
    expect(convert).toHaveBeenCalledWith({ id: 'm1', model: 'TeamMember' });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ baseRecipientIds: ['m1'], event: 'assigned' }));
  });

  it('leaves the lead with the owner when no Manager is eligible', async () => {
    setting(true);
    pickNextAssignee.mockResolvedValue(null);
    const convert = jest.fn().mockResolvedValue({ _id: 'lead1' });
    await autoConvert('ws', 'Contact Us', convert);
    expect(convert).toHaveBeenCalledWith(null);
    expect(notify).not.toHaveBeenCalled();
  });

  it('never throws when conversion fails', async () => {
    setting(true);
    pickNextAssignee.mockResolvedValue(null);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(autoConvert('ws', 'No name field', async () => { throw new Error('no name'); })).resolves.toBeUndefined();
  });
});
