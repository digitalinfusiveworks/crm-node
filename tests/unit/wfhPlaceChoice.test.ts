import { placesFor } from '../../src/services/geofenceService';

const approved = [{ _id: 'home' }, { _id: 'pg' }];

it('checks attendance against the location chosen on the request', () => {
  expect(placesFor({ placeId: 'pg' }, approved)).toEqual([{ _id: 'pg' }]);
});

it('accepts any approved location when the request has none (assigned or older requests)', () => {
  expect(placesFor({}, approved)).toEqual(approved);
});

it('allows none once the chosen location is no longer approved', () => {
  expect(placesFor({ placeId: 'gone' }, approved)).toEqual([]);
});
