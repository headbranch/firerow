import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterError, matches, stateOps, valueOps, type Filter, type FilterOp } from '../src/filters.ts';
import type { Col } from '../src/model.ts';

const col = (type: Col['type'], guessed = false): Col => ({ field: 'f', type, bare: guessed, isNew: guessed, guessed });
const f = (op: FilterOp, value = ''): Filter => ({ field: 'f', op, value });
const which = (c: Col, filter: Filter, cells: string[]) => cells.filter((t) => matches(c, t, filter));

test('filters: missing, null and empty text are three different things', () => {
  const text = col('string');
  const num = col('number');
  assert.deepEqual(which(text, f('missing'), ['', '""', 'null', 'a']), ['']);
  assert.deepEqual(which(text, f('empty'), ['', '""', 'null', 'a']), ['""']);
  // In a plain text column, null is just the word.
  assert.deepEqual(which(text, f('present'), ['', '""', 'null', 'a']), ['""', 'null', 'a']);
  assert.deepEqual(which(num, f('null'), ['', 'null', ' null ', '0']), ['null', ' null ']);
  assert.deepEqual(which(num, f('present'), ['', 'null', '0']), ['0']);
});

test('filters: comparisons never match missing or null cells', () => {
  const num = col('number');
  assert.deepEqual(which(num, f('ne', '5'), ['', 'null', '5', '6']), ['6']);
  assert.deepEqual(which(num, f('lt', '10'), ['', 'null', '-1', '10']), ['-1']);
  assert.deepEqual(which(col('string'), f('ne', 'x'), ['', '""', 'x', 'y']), ['""', 'y']);
});

test('filters: numbers compare as numbers, text as text (leading zeros kept)', () => {
  assert.deepEqual(which(col('number'), f('gt', '9'), ['10', '9', '100', '8.5']), ['10', '100']);
  assert.deepEqual(which(col('string'), f('eq', '0123'), ['0123', '123']), ['0123']);
  assert.deepEqual(which(col('string'), f('contains', 'AN'), ['Ana', 'Ben', 'Dana']), ['Ana', 'Dana']);
  // Auto columns compare numbers as numbers, text as text, and never one with the other.
  assert.deepEqual(which(col('string', true), f('gt', '9'), ['10', 'abc', '8']), ['10']);
  assert.deepEqual(which(col('string', true), f('gt', 'b'), ['abc', 'cat', '10']), ['cat']);
});

test('filters: a cell that is not a valid number matches no number comparison', () => {
  const num = col('number');
  assert.deepEqual(which(num, f('gt', '90000'), ['lots', '95000', '1e5']), ['95000', '1e5']);
  assert.deepEqual(which(num, f('ne', '5'), ['lots', '6']), ['6']);
  assert.deepEqual(which(num, f('present'), ['lots']), ['lots']);
});

test('filters: dates compare by time, booleans by value', () => {
  const ts = col('timestamp');
  assert.deepEqual(which(ts, f('gte', '2024-05-01'), ['2024-04-30T23:59:59Z', '2024-05-01T00:00:00.000000001Z', '2025-01-01T00:00:00Z', '']),
    ['2024-05-01T00:00:00.000000001Z', '2025-01-01T00:00:00Z']);
  assert.deepEqual(which(col('boolean'), f('true'), ['true', 'TRUE', 'false', '', 'null']), ['true', 'TRUE']);
});

test('filters: each type offers the conditions that make sense, and checks the value', () => {
  assert.deepEqual(stateOps(col('string')), ['missing', 'empty', 'present']);
  assert.deepEqual(stateOps(col('number')), ['missing', 'null', 'present']);
  assert.deepEqual(valueOps(col('boolean')), ['true', 'false']);
  assert.deepEqual(valueOps(col('map')), ['contains']);
  assert.match(filterError(col('number'), 'gt', 'lots')!, /not a number/);
  assert.match(filterError(col('timestamp'), 'lt', 'soon')!, /not a date/);
  assert.equal(filterError(col('number'), 'missing', ''), undefined);
  assert.equal(filterError(col('string'), 'eq', ''), 'Type a value to compare with.');
});

test('sorting: values in order, then null, then missing, in either direction', async () => {
  const { sortCompare } = await import('../src/filters.ts');
  const sorted = (c: Col, cells: string[], dir: 'asc' | 'desc') => [...cells].sort((a, b) => sortCompare(c, a, b, dir));
  assert.deepEqual(sorted(col('number'), ['10', '', 'null', '9', '100', 'lots'], 'asc'), ['9', '10', '100', 'lots', 'null', '']);
  assert.deepEqual(sorted(col('number'), ['10', '', 'null', '9', 'lots'], 'desc'), ['10', '9', 'lots', 'null', '']);
  assert.deepEqual(sorted(col('string'), ['b', '""', 'a', '', 'null'], 'asc'), ['""', 'a', 'b', 'null', '']);
  assert.deepEqual(sorted(col('timestamp'), ['2024-05-02T00:00:00Z', '2024-05-01T00:00:00Z'], 'asc'), ['2024-05-01T00:00:00Z', '2024-05-02T00:00:00Z']);
});
