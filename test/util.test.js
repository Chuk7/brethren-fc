import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalisePhone, nextGameDate, prettyTime } from '../src/util.js';

test('normalisePhone handles Nigerian formats', () => {
  assert.equal(normalisePhone('0803 123 4567'), '2348031234567');
  assert.equal(normalisePhone('+234 803 123 4567'), '2348031234567');
  assert.equal(normalisePhone('8031234567'), '2348031234567');
  assert.equal(normalisePhone('00447700900123'), '447700900123');
  assert.equal(normalisePhone('12'), null);
});

test('nextGameDate uses Lagos time and rolls over Sunday night', () => {
  // Saturday 7pm Lagos
  assert.equal(nextGameDate(Date.parse('2026-12-19T18:00:00Z')), '2026-12-20');
  // Sunday 3pm Lagos -> today
  assert.equal(nextGameDate(Date.parse('2026-12-20T14:00:00Z')), '2026-12-20');
  // Sunday 10:30pm Lagos (21:30 UTC) -> next week
  assert.equal(nextGameDate(Date.parse('2026-12-20T21:30:00Z')), '2026-12-27');
  // Saturday 23:30 UTC is already Sunday 00:30 in Lagos
  assert.equal(nextGameDate(Date.parse('2026-12-19T23:30:00Z')), '2026-12-20');
  // Monday
  assert.equal(nextGameDate(Date.parse('2026-12-14T09:00:00Z')), '2026-12-20');
});

test('prettyTime', () => {
  assert.equal(prettyTime('17:00'), '5pm');
  assert.equal(prettyTime('09:30'), '9:30am');
  assert.equal(prettyTime('12:00'), '12pm');
});
