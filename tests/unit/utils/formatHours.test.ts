import { formatHoursLabel, withHoursLabel } from '../../../src/utils/formatHours';

describe('utils/formatHours', () => {
  it.each([
    [8.98, '8h 59m'],
    [8, '8h'],
    [0.5, '30m'],
    [0, '0m'],
    [1.0167, '1h 1m'],
    [7.999, '8h'],
  ])('TC-UNIT-HRS-001 formats %s as "%s"', (input, expected) => {
    expect(formatHoursLabel(input)).toBe(expected);
  });

  it('TC-UNIT-HRS-002 returns null for null/undefined/NaN', () => {
    expect(formatHoursLabel(null)).toBeNull();
    expect(formatHoursLabel(undefined)).toBeNull();
    expect(formatHoursLabel(NaN)).toBeNull();
  });

  it('TC-UNIT-HRS-003 withHoursLabel adds the label to a plain object without mutating it', () => {
    const rec = { hoursWorked: 2.25, id: 1 };
    const out = withHoursLabel(rec);
    expect(out).toEqual({ hoursWorked: 2.25, id: 1, hoursWorkedLabel: '2h 15m' });
    expect(rec).not.toHaveProperty('hoursWorkedLabel');
  });

  it('TC-UNIT-HRS-004 withHoursLabel calls toObject() on Mongoose-like documents', () => {
    const doc = { toObject: () => ({ hoursWorked: 1 }) };
    expect(withHoursLabel(doc as any)).toEqual({ hoursWorked: 1, hoursWorkedLabel: '1h' });
  });
});
