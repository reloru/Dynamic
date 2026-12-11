import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ID_RE, randomId } from './http.ts';

test('randomId returns ids that match ID_RE', () => {
  for (let i = 0; i < 1000; i++) assert.match(randomId(), ID_RE);
  assert.equal(randomId(5).length, 5);
});

test('randomId uses every character about equally (no modulo bias)', () => {
  const counts = new Map<string, number>();
  const n = 20000;
  for (let i = 0; i < n; i++) for (const ch of randomId()) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  assert.equal(counts.size, 62);
  const expected = (n * 22) / 62;
  // With the old `b % 62`, the first 8 letters came up 5/4 as often (+25%); allow ±8% here.
  for (const [ch, c] of counts) assert.ok(Math.abs(c - expected) / expected < 0.08, `${ch}: ${c} vs ${expected.toFixed(0)}`);
});
