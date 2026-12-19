import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calendarDate, dateStart, paidThrough, termEnd } from './billing-calendar';

test('month-end billing stays at month end when buying several periods', () => {
  const anchor = dateStart('2025-01-31');
  const february = termEnd(anchor, anchor, 1);
  assert.equal(calendarDate(february), '2025-02-28');
  const next = termEnd(anchor, february, 3);
  assert.equal(calendarDate(next), '2025-05-31');
  assert.equal(paidThrough(next), '2025-05-30');
});

test('a clipped billing day returns to its original day the following month', () => {
  const anchor = dateStart('2025-01-30');
  const february = termEnd(anchor, anchor, 1);
  assert.equal(calendarDate(february), '2025-02-28');
  assert.equal(calendarDate(termEnd(anchor, february, 1)), '2025-03-30');
});

test('annual terms retain the calendar anchor through leap years', () => {
  const anchor = new Date('2024-02-29T13:30:00.000Z');
  let startsAt = anchor;
  for (let year = 2025; year <= 2028; year += 1) {
    startsAt = termEnd(anchor, startsAt, 12);
    assert.equal(
      startsAt.toISOString(),
      year + (year === 2028 ? '-02-29' : '-02-28') + 'T13:30:00.000Z',
    );
  }
});
