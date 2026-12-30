import { Types } from 'mongoose';
import { formatInTimeZone } from 'date-fns-tz';
import { MeetingSettings } from '../../models/Meetings';

export async function financeCalendar(workspaceId: Types.ObjectId) {
  const settings = await MeetingSettings.findOne({ workspaceId }).select('defaultTimezone').lean();
  let timeZone = settings?.defaultTimezone || 'Asia/Kolkata';
  const now = new Date();
  let today: string;
  try { today = formatInTimeZone(now, timeZone, 'yyyy-MM-dd'); }
  catch {
    timeZone = 'Asia/Kolkata';
    today = formatInTimeZone(now, timeZone, 'yyyy-MM-dd');
  }

  function dayOf(date: Date) {
    const iso = date.toISOString();
    // A date-only value has historically been stored at UTC midnight.
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : formatInTimeZone(date, timeZone, 'yyyy-MM-dd');
  }

  return { today, timeZone, dayOf };
}

export async function financeToday(workspaceId: Types.ObjectId) {
  return (await financeCalendar(workspaceId)).today;
}
