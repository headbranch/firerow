import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildColumns, docsToCsv, writeCsv } from '../src/table.js';
import { csvPath, snapshotPath } from '../src/paths.js';
import { writeSnapshot, type Snapshot } from '../src/snapshot.js';
import { MultiSheet, parsePath, SaveRefused } from '../src/web/multi.js';
import type { Sheet, SheetEdit } from '../src/web/protocol.js';
import { serveEditor } from '../src/web/server.js';

const A = ['users', 'u1', 'orders'];
const B = ['users', 'u2', 'orders'];

/** Two order subcollections; `code` is a number in one and text in the other. */
function workspace(): { root: string; csv: (segs: string[]) => string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firerow-multi-'));
  const pull = (segs: string[], docs: Snapshot['docs']) => {
    const columns = buildColumns(docs);
    writeSnapshot(snapshotPath(root, segs), { collection: segs.join('/'), pulledAt: new Date().toISOString(), columns, docs });
    writeCsv(csvPath(root, segs), docsToCsv(docs, columns));
  };
  pull(A, [
    { id: 'o1', updateTime: '1.0', fields: { item: { t: 'string', v: 'pen' }, qty: { t: 'number', v: 2 }, code: { t: 'number', v: 7 } } },
    { id: 'o2', updateTime: '1.0', fields: { item: { t: 'string', v: 'ink' }, qty: { t: 'number', v: 1 } } },
  ]);
  pull(B, [
    { id: 'o9', updateTime: '1.0', fields: { item: { t: 'string', v: 'pad' }, code: { t: 'string', v: '007' }, zip: { t: 'string', v: '01234' } } },
  ]);
  return { root, csv: (segs) => fs.readFileSync(csvPath(root, segs), 'utf8') };
}

const asEdit = (sheet: Sheet): SheetEdit => ({
  columns: sheet.columns.map((c) => ({ field: c.field, type: c.type, bare: c.bare })),
  rows: sheet.rows.filter((r) => r.status !== 'deleted').map((r) => ({ id: r.id, cells: [...r.cells] })),
});
const col = (sheet: Sheet | SheetEdit, field: string) => sheet.columns.findIndex((c) => c.field === field);

test('multi: rows are identified by path, and a sheet saved unchanged writes nothing', () => {
  const { root, csv } = workspace();
  const before = [csv(A), csv(B)];
  const multi = new MultiSheet(root, [A, B], 'users/*/orders');
  const sheet = multi.load();
  assert.deepEqual(sheet.rows.map((r) => [r.id, r.status]), [['users/u1/orders/o1', 'kept'], ['users/u1/orders/o2', 'kept'], ['users/u2/orders/o9', 'kept']]);
  assert.deepEqual(sheet.collections?.map((c) => c.name), ['users/u1/orders', 'users/u2/orders']);
  // Text keeps its leading zeros; a field one collection doesn't have is blank there, and blank as pulled.
  assert.equal(sheet.rows[2].cells[col(sheet, 'zip')], '01234');
  assert.equal(sheet.rows[0].cells[col(sheet, 'zip')], '');
  assert.equal(sheet.pulled['users/u1/orders/o1'][col(sheet, 'zip')], '');

  assert.deepEqual(multi.check(asEdit(sheet)), { problems: [], plan: { creates: 0, updates: 0, deletes: 0, droppedColumns: [], renames: [] } });
  assert.deepEqual(multi.save(asEdit(sheet)).files, []);
  assert.deepEqual([csv(A), csv(B)], before);
  assert.equal(multi.hash(), sheet.hash);
});

test('multi: a field typed differently per collection is shown mixed, and each CSV keeps its own type', () => {
  const { root, csv } = workspace();
  const multi = new MultiSheet(root, [A, B], 'users/*/orders');
  const sheet = multi.load();
  const j = col(sheet, 'code');
  assert.equal(sheet.columns[j].type, 'any');
  assert.equal(sheet.rows[0].cells[j], '7');
  assert.equal(sheet.rows[2].cells[j], '007'); // leading zeros: read as text even in a mixed column

  const edit = asEdit(sheet);
  edit.rows[2].cells[j] = '"8"'; // quoted: text, though it looks like a number
  edit.rows[0].cells[j] = '8';
  assert.deepEqual(multi.check(edit).plan?.updates, 2);
  const { files } = multi.save(edit);
  assert.deepEqual(files.sort(), ['collections/users/u1/orders/documents.csv', 'collections/users/u2/orders/documents.csv'].sort());
  assert.match(csv(A), /code:number/);
  assert.match(csv(A), /o1,8,pen,2/);
  assert.match(csv(B), /code:string/);
  assert.match(csv(B), /o9,8,pad,01234/);
});

test('multi: only the CSV that changed is written', () => {
  const { root, csv } = workspace();
  const before = csv(B);
  const multi = new MultiSheet(root, [A, B], 'users/*/orders');
  const edit = asEdit(multi.load());
  edit.rows[1].cells[col(edit, 'qty')] = '5';
  assert.deepEqual(multi.save(edit).files, ['collections/users/u1/orders/documents.csv']);
  assert.match(csv(A), /o2,,ink,5/);
  assert.equal(csv(B), before);
});

test('multi: new documents go to the collection their path names; bad paths are pointed at, and refuse a save', () => {
  const { root, csv } = workspace();
  const multi = new MultiSheet(root, [A, B], 'users/*/orders');
  const edit = asEdit(multi.load());
  const blank = () => edit.columns.map(() => '');
  edit.rows.push({ id: 'users/u2/orders/', cells: Object.assign(blank(), { [col(edit, 'item')]: 'cup' }) });
  edit.rows.push({ id: 'users/u2/orders/', cells: Object.assign(blank(), { [col(edit, 'item')]: 'mug' }) }); // two auto ids are fine
  edit.rows.push({ id: 'users/u1/orders/o7', cells: Object.assign(blank(), { [col(edit, 'item')]: 'box' }) });
  assert.deepEqual(multi.check(edit), { problems: [], plan: { creates: 3, updates: 0, deletes: 0, droppedColumns: [], renames: [] } });

  edit.rows.push({ id: 'users/u3/orders/x', cells: blank() });
  edit.rows.push({ id: 'users/u1/orders/o7', cells: blank() });
  const { problems } = multi.check(edit);
  assert.deepEqual(problems.map((p) => p.row), [6, 7]);
  assert.match(problems[0].message, /users\/u3\/orders isn't one of the collections open here/);
  assert.match(problems[1].message, /used twice/);

  const before = csv(A);
  assert.throws(() => multi.save(edit), SaveRefused);
  assert.equal(csv(A), before);
});

test('multi: a new field goes only to the collections given values for it, or to all when it is empty', () => {
  const { root, csv } = workspace();
  const multi = new MultiSheet(root, [A, B], 'users/*/orders');
  const edit = asEdit(multi.load());
  edit.columns.push({ field: 'gift', type: 'boolean', bare: false }, { field: 'note', type: 'string', bare: false });
  for (const r of edit.rows) r.cells.push(r.id === 'users/u2/orders/o9' ? 'true' : '', '');
  assert.equal(multi.check(edit).plan?.updates, 1);
  multi.save(edit);
  assert.doesNotMatch(csv(A).split('\r\n')[0], /gift/);
  assert.match(csv(B).split('\r\n')[0], /gift:boolean/);
  assert.match(csv(A).split('\r\n')[0], /note:string$/);
  assert.match(csv(B).split('\r\n')[0], /note:string$/);
});

test('multi: a document deleted in one collection and recreated in another is caught as a move', () => {
  const { root } = workspace();
  const multi = new MultiSheet(root, [A, B], 'users/*/orders');
  const edit = asEdit(multi.load());
  const o2 = edit.rows.findIndex((r) => r.id === 'users/u1/orders/o2');
  const [row] = edit.rows.splice(o2, 1);
  edit.rows.push({ id: 'users/u2/orders/o2', cells: row.cells });
  const { problems } = multi.check(edit);
  assert.equal(problems.length, 1);
  assert.match(problems[0].message, /^Looks like users\/u1\/orders\/o2 was moved to users\/u2\/orders\/o2/);
});

test('multi: paths', () => {
  assert.deepEqual(parsePath('users/u1/orders/o1'), { collection: 'users/u1/orders', id: 'o1' });
  assert.deepEqual(parsePath(' users/u1/orders/ '), { collection: 'users/u1/orders', id: '' });
  assert.deepEqual(parsePath('users\\u1\\orders\\o1'), { collection: 'users/u1/orders', id: 'o1' });
  assert.equal(typeof parsePath('o1'), 'string');
  assert.equal(typeof parsePath(''), 'string');
});

test('multi: the server saves several collections, and refuses when any of their CSVs changed', async () => {
  const { root, csv } = workspace();
  const assets = fs.mkdtempSync(path.join(os.tmpdir(), 'firerow-assets-'));
  fs.writeFileSync(path.join(assets, 'index.html'), '<!doctype html><title>t</title>');
  const server = await serveEditor({ root, collections: [A, B], label: 'users/*/orders', assets });
  try {
    const base = server.url.replace(/\/#.*$/, '');
    const headers = { 'Content-Type': 'application/json', 'X-Firerow-Token': server.url.split('#t=')[1] };
    const post = (p: string, body: unknown) => fetch(base + p, { method: 'POST', body: JSON.stringify(body), headers });
    const sheet = (await (await fetch(`${base}/api/sheet`, { headers })).json()) as Sheet;
    assert.equal(sheet.collection, 'users/*/orders');
    const edit = asEdit(sheet);
    edit.rows[2].cells[col(edit, 'item')] = 'notebook';
    const saved = await post('/api/save', { ...edit, hash: sheet.hash });
    assert.equal(saved.status, 200);
    const { hash, files } = await saved.json();
    assert.deepEqual(files, ['collections/users/u2/orders/documents.csv']);
    assert.match(csv(B), /notebook/);

    fs.appendFileSync(csvPath(root, A), 'o5,cap,1,\r\n');
    assert.equal((await post('/api/save', { ...edit, hash })).status, 409);
    edit.rows.push({ id: 'nowhere', cells: edit.columns.map(() => 'x') });
    const fresh = (await (await fetch(`${base}/api/hash`, { headers })).json()).hash;
    assert.equal((await post('/api/save', { ...edit, hash: fresh })).status, 422);
  } finally {
    await server.close();
  }
});
