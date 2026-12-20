import { bankDateRange, bankDayDistance } from './jakarta-calendar';

describe('Bank matching uses calendar days in Jakarta', () => {
  it('includes the whole third day in both directions across a year boundary', () => {
    const date = new Date('2026-12-31T17:00:00Z'); // 1 January WIB
    const range = bankDateRange(date);
    expect(range).toEqual({ gte: new Date('2026-12-28T17:00:00Z'), lt: new Date('2027-01-04T17:00:00Z') });
    expect(bankDayDistance(date, new Date(range.gte.getTime() - 1))).toBe(4);
    expect(bankDayDistance(range.gte, date)).toBe(3);
    expect(bankDayDistance(new Date(range.lt.getTime() - 1), date)).toBe(3);
    expect(bankDayDistance(range.lt, date)).toBe(4);
  });
});
