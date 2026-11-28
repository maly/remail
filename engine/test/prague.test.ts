import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDays, dayKey, formatLocal, localToUtc, offsetMs, slotUtc } from '../src/prague.ts';

const Z = (iso: string) => Date.parse(iso);

test('slotUtc for 07:00 and 15:00 across both DST switches of 2026', () => {
  // Spring forward: Sunday 29 March 2026, 02:00 CET → 03:00 CEST.
  assert.equal(slotUtc('2026-03-28', 7), Z('2026-03-28T06:00:00Z'));
  assert.equal(slotUtc('2026-03-28', 15), Z('2026-03-28T14:00:00Z'));
  assert.equal(slotUtc('2026-03-29', 7), Z('2026-03-29T05:00:00Z'));
  assert.equal(slotUtc('2026-03-29', 15), Z('2026-03-29T13:00:00Z'));
  // Fall back: Sunday 25 October 2026, 03:00 CEST → 02:00 CET.
  assert.equal(slotUtc('2026-10-24', 7), Z('2026-10-24T05:00:00Z'));
  assert.equal(slotUtc('2026-10-24', 15), Z('2026-10-24T13:00:00Z'));
  assert.equal(slotUtc('2026-10-25', 7), Z('2026-10-25T06:00:00Z'));
  assert.equal(slotUtc('2026-10-25', 15), Z('2026-10-25T14:00:00Z'));
  // Year boundary and leap-free February.
  assert.equal(slotUtc('2026-12-31', 15), Z('2026-12-31T14:00:00Z'));
  assert.throws(() => slotUtc('2026-02-29', 7), /invalid day key/);
});

test('localToUtc resolves the DST switch hours deterministically', () => {
  // Repeated hour on 25 October: first occurrence (CEST).
  assert.equal(localToUtc('2026-10-25', 2, 30), Z('2026-10-25T00:30:00Z'));
  // Skipped hour on 29 March: after the gap.
  assert.equal(formatLocal(localToUtc('2026-03-29', 2, 30)), '29. 3. 2026 03:30');
  assert.equal(offsetMs(Z('2026-03-29T00:59:59Z')), 3_600_000);
  assert.equal(offsetMs(Z('2026-03-29T01:00:00Z')), 7_200_000);
});

test('dayKey switches at Prague midnight in winter, summer and on both DST days', () => {
  assert.equal(dayKey(Z('2026-01-15T22:59:59.999Z')), '2026-01-15');
  assert.equal(dayKey(Z('2026-01-15T23:00:00Z')), '2026-01-16');
  assert.equal(dayKey(Z('2026-07-01T21:59:59.999Z')), '2026-07-01');
  assert.equal(dayKey(Z('2026-07-01T22:00:00Z')), '2026-07-02');
  // 29 March is a 23-hour day: starts 23:00Z (CET), ends 22:00Z (CEST).
  assert.equal(dayKey(Z('2026-03-28T23:00:00Z')), '2026-03-29');
  assert.equal(dayKey(Z('2026-03-29T21:59:59.999Z')), '2026-03-29');
  assert.equal(dayKey(Z('2026-03-29T22:00:00Z')), '2026-03-30');
  // 25 October is a 25-hour day: starts 22:00Z (CEST), ends 23:00Z (CET).
  assert.equal(dayKey(Z('2026-10-24T21:59:59.999Z')), '2026-10-24');
  assert.equal(dayKey(Z('2026-10-24T22:00:00Z')), '2026-10-25');
  assert.equal(dayKey(Z('2026-10-25T22:59:59.999Z')), '2026-10-25');
  assert.equal(dayKey(Z('2026-10-25T23:00:00Z')), '2026-10-26');
});

test('addDays and formatLocal', () => {
  assert.equal(addDays('2026-03-28', 1), '2026-03-29');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(formatLocal(Z('2026-11-19T06:00:00Z')), '19. 11. 2026 07:00');
  assert.equal(formatLocal(Z('2026-07-04T13:05:00Z')), '4. 7. 2026 15:05');
});
