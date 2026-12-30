// The cover-image script deals pictures out like a shuffled deck: even, random, never the same twice in a row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dealIndexes } from '../src/utils/coverDistribution';

const tally = (xs: number[], size: number) => xs.reduce((c, i) => { c[i] += 1; return c; }, new Array(size).fill(0) as number[]);

test('every picture is used the same number of times, give or take one', () => {
  for (const [count, pool] of [[100, 29], [29, 29], [7, 29], [1000, 29], [58, 29]]) {
    const counts = tally(dealIndexes(count, pool), pool);
    assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, `${count} items over ${pool} pictures: ${counts}`);
    assert.equal(counts.reduce((a, b) => a + b, 0), count);
  }
});

test('29 items over 29 pictures uses each picture exactly once', () => {
  assert.deepEqual(tally(dealIndexes(29, 29), 29), new Array(29).fill(1));
});

test('the same picture never lands on two neighbours', () => {
  const xs = dealIndexes(500, 5);
  for (let i = 1; i < xs.length; i += 1) assert.notEqual(xs[i], xs[i - 1]);
});

test('the order is random, not the folder order', () => {
  assert.notDeepEqual(dealIndexes(29, 29), Array.from({ length: 29 }, (_, i) => i));
});

test('edge cases: no items, one picture, bad input', () => {
  assert.deepEqual(dealIndexes(0, 3), []);
  assert.deepEqual(dealIndexes(3, 1), [0, 0, 0]);
  assert.throws(() => dealIndexes(3, 0));
  assert.throws(() => dealIndexes(-1, 3));
});
