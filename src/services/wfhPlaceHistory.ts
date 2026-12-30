import WfhPlaceHistory, { IWfhPlaceHistory } from '../models/WfhPlaceHistory';

type Action = IWfhPlaceHistory['action'];

const row = (place: any, action: Action, actorId: any, at: Date, note?: string) => ({
  workspaceId: place.workspaceId, memberId: place.memberId, placeId: place._id,
  label: place.label, address: place.address, action, actorId, at, note: note || undefined,
});

/** Locations saved before history existed get their known events written once. */
export async function seedHistory(place: any): Promise<void> {
  try {
    if (await WfhPlaceHistory.exists({ placeId: place._id })) return;
    const rows = [row(place, 'added', place.memberId, place.createdAt ?? new Date())];
    if (place.reviewedAt && place.status !== 'pending') {
      rows.push(row(place, place.status as Action, place.reviewedBy, place.reviewedAt, place.reviewNote));
    }
    await WfhPlaceHistory.insertMany(rows);
  } catch (err) { console.error('[wfh/places/history]', err); }
}

/** A failed history write is logged and never undoes the action itself. */
export async function recordHistory(place: any, action: Action, actorId: string, note?: string): Promise<void> {
  try {
    await WfhPlaceHistory.create(row(place, action, actorId, new Date(), note));
  } catch (err) { console.error('[wfh/places/history]', err); }
}
