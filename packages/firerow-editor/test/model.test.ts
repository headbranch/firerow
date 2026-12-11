import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Model } from '../src/model.ts';
import type { Sheet } from '../src/protocol.ts';

const sheet = (): Sheet => ({
  collection: 'c', file: 'c.csv', projectId: 'p', pulledAt: '', partial: false, hash: 'h1', conflicts: [],
  columns: [
    { field: 'name', type: 'string', bare: false, isNew: false, guessed: false },
    { field: 'n', type: 'number', bare: false, isNew: false, guessed: false },
  ],
  rows: [
    { id: 'a', cells: ['A', '1'], status: 'kept' },
    { id: 'b', cells: ['B', '2'], status: 'kept' },
    { id: 'c', cells: ['C', '3'], status: 'kept' },
    { id: 'd', cells: ['D', '4'], status: 'kept' },
    { id: 'gone', cells: ['G', '5'], status: 'deleted' },
  ],
  pulled: {},
});

test('patch: an unchanged sheet is one run of rows', () => {
  const m = new Model();
  m.load(sheet());
  assert.deepEqual(m.toPatch(), { base: 'h1', columns: m.toEdit([]).columns, from: [0, 1], rows: [[0, 4]] });
});

test('patch: edited, deleted and restored rows break the runs; undone edits rejoin them', () => {
  const m = new Model();
  m.load(sheet());
  const [a, b, c, , gone] = m.rows;
  m.setCell(b.key, 0, 'Bee');
  m.deleteRow(c.key);
  m.restoreRow(gone.key);
  assert.deepEqual(m.toPatch().rows, [[0, 1], { id: 'b', cells: ['Bee', '2'] }, [3, 1], { id: 'gone', cells: ['G', '5'] }]);
  m.undo(); m.undo(); m.undo();
  assert.deepEqual(m.toPatch().rows, [[0, 4]]);
  assert.equal(m.row(a.key), a);
});

test('patch: columns are mapped to the loaded ones; a new column with values sends those rows whole', () => {
  const m = new Model();
  m.load(sheet());
  m.addColumn('level', 'number', '');
  m.removeColumn(0);
  m.setCell(m.rows[2].key, 1, '9');
  const p = m.toPatch();
  assert.deepEqual(p.from, [1, -1]);
  assert.deepEqual(p.rows, [[0, 2], { id: 'c', cells: ['3', '9'] }, [3, 1]]);
});
