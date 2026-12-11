import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildColumns, docsToCsv, writeCsv } from '../src/table.js';
import { csvPath, snapshotPath } from '../src/paths.js';
import { writeSnapshot, type Snapshot } from '../src/snapshot.js';
import type { SheetEdit } from '../src/web/protocol.js';
import { serveEditor } from '../src/web/server.js';
import { asEdit, BadRequest, checkEdit, editToCsv, loadSheet } from '../src/web/sheet.js';

const docs: Snapshot['docs'] = [
  { id: 'e01', updateTime: '1.0', fields: { name: { t: 'string', v: 'Ana' }, zip: { t: 'string', v: '01234' }, salary: { t: 'number', v: 61000 }, active: { t: 'boolean', v: true } } },
  { id: 'e02', updateTime: '1.0', fields: { name: { t: 'string', v: '' }, salary: { t: 'number', v: 12345678901234567890 } } },
  { id: 'e03', updateTime: '1.0', fields: { name: { t: 'string', v: 'Cy' }, joined: { t: 'timestamp', v: { s: 1700000000, n: 123456789 } } } },
];

/** A workspace with the employees collection pulled. */
function workspace(): { root: string; snap: Snapshot; csv: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firerow-web-'));
  const columns = buildColumns(docs);
  const snap: Snapshot = { collection: 'employees', pulledAt: new Date().toISOString(), columns, docs };
  writeSnapshot(snapshotPath(root, ['employees']), snap);
  const csv = docsToCsv(docs, columns);
  writeCsv(csvPath(root, ['employees']), csv);
  return { root, snap, csv };
}

const asSaved = (sheet: ReturnType<typeof loadSheet>): SheetEdit => ({
  columns: sheet.columns.map((c) => ({ field: c.field, type: c.type, bare: c.bare })),
  rows: sheet.rows.filter((r) => r.status !== 'deleted').map((r) => ({ id: r.id, cells: r.cells })),
});

test('web: a loaded sheet saved without edits is byte-identical to what pull wrote', () => {
  const { root, csv } = workspace();
  const sheet = loadSheet(root, ['employees']);
  assert.equal(editToCsv(asSaved(sheet)), csv);
  assert.deepEqual(sheet.rows.map((r) => r.status), ['kept', 'kept', 'kept']);
  // Leading zeros, empty strings and long numbers come through as the CSV's text.
  const col = (f: string) => sheet.columns.findIndex((c) => c.field === f);
  assert.equal(sheet.rows[0].cells[col('zip')], '01234');
  assert.equal(sheet.rows[1].cells[col('name')], '""');
  assert.equal(sheet.rows[1].cells[col('zip')], '');
  assert.equal(sheet.rows[2].cells[col('joined')], sheet.pulled.e03[col('joined')]);
});

test('web: documents removed from the CSV come back as deleted rows, with their pulled cells', () => {
  const { root, snap } = workspace();
  const sheet = loadSheet(root, ['employees']);
  const edit = asSaved(sheet);
  edit.rows = edit.rows.filter((r) => r.id !== 'e02');
  edit.rows.push({ id: 'e09', cells: edit.columns.map(() => '') });
  writeCsv(csvPath(root, ['employees']), editToCsv(edit));
  const again = loadSheet(root, ['employees']);
  assert.deepEqual(again.rows.map((r) => [r.id, r.status]), [['e01', 'kept'], ['e03', 'kept'], ['e09', 'new'], ['e02', 'deleted']]);
  assert.deepEqual(again.rows[3].cells, again.pulled.e02);
  assert.deepEqual(checkEdit(snap, edit).plan, { creates: 1, updates: 0, deletes: 1, droppedColumns: [], renames: [] });
});

test('web: check points at the cell and row with each problem', () => {
  const { root, snap } = workspace();
  const edit = asSaved(loadSheet(root, ['employees']));
  const col = (f: string) => edit.columns.findIndex((c) => c.field === f);
  edit.rows[0].cells[col('salary')] = 'lots';
  edit.rows[1].cells[col('active')] = 'maybe';
  edit.rows.push({ id: 'e01', cells: edit.columns.map(() => '') });
  edit.rows.push({ id: '__x__', cells: edit.columns.map(() => '') });
  const { problems, plan } = checkEdit(snap, edit);
  assert.equal(plan, undefined);
  assert.deepEqual(problems.map((p) => [p.row, p.col]), [[0, col('salary')], [1, col('active')], [4, undefined], [3, undefined]]);
  assert.match(problems[0].message, /^"lots" is not a number/);
});

test('web: an edited sheet reports the same plan as firerow status, including new fields', () => {
  const { root, snap } = workspace();
  const edit = asSaved(loadSheet(root, ['employees']));
  edit.columns.push({ field: 'team', type: 'string', bare: true });
  edit.rows.forEach((r, i) => r.cells.push(i === 0 ? '42' : ''));
  edit.rows[2].cells[edit.columns.findIndex((c) => c.field === 'name')] = 'Cyrus';
  edit.rows.push({ id: '', cells: edit.columns.map((c) => (c.field === 'name' ? 'New' : '')) });
  assert.deepEqual(checkEdit(snap, edit), { problems: [], plan: { creates: 1, updates: 2, deletes: 0, droppedColumns: [], renames: [] } });
  // A bare header stays bare, so its values keep being guessed.
  assert.match(editToCsv(edit).split('\r\n')[0], /,team$/);
});

test('web: request bodies that are not sheets are refused', () => {
  assert.throws(() => asEdit({ columns: [{ field: 'a', type: 'text', bare: false }], rows: [] }), BadRequest);
  assert.throws(() => asEdit({ columns: [], rows: [{ id: 1, cells: [] }] }), BadRequest);
  assert.doesNotThrow(() => asEdit({ columns: [{ field: 'a', type: 'string', bare: false }], rows: [{ id: '', cells: ['x'] }] }));
});

test('web: the server needs its token and host, and refuses to save over outside changes', async () => {
  const { root } = workspace();
  const assets = fs.mkdtempSync(path.join(os.tmpdir(), 'firerow-assets-'));
  fs.writeFileSync(path.join(assets, 'index.html'), '<!doctype html><title>t</title>');
  const server = await serveEditor({ root, segs: ['employees'], assets });
  try {
    const base = server.url.replace(/\/#.*$/, '');
    const token = server.url.split('#t=')[1];
    const get = (p: string, headers: Record<string, string> = {}) => fetch(base + p, { headers });
    const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(base + p, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', 'X-Firerow-Token': token, ...headers } });

    assert.equal((await get('/')).status, 200);
    assert.equal((await get('/../package.json')).status, 404);
    assert.equal((await get('/api/sheet')).status, 401);
    assert.equal((await get('/api/sheet', { 'X-Firerow-Token': 'nope' })).status, 401);
    assert.equal((await post('/api/check', {}, { Origin: 'http://evil.example' })).status, 403);
    assert.equal((await post('/api/check', { not: 'a sheet' })).status, 400);

    const sheet = await (await get('/api/sheet', { 'X-Firerow-Token': token })).json();
    const edit = asSaved(sheet);
    edit.rows[0].cells[0] = 'Ana Maria';
    const saved = await post('/api/save', { ...edit, hash: sheet.hash });
    assert.equal(saved.status, 200);
    const { hash } = await saved.json();
    assert.match(fs.readFileSync(csvPath(root, ['employees']), 'utf8'), /Ana Maria/);

    // Another program changes the file: a save based on the old hash is refused.
    fs.appendFileSync(csvPath(root, ['employees']), 'e10,x,,,,\r\n');
    const refused = await post('/api/save', { ...edit, hash });
    assert.equal(refused.status, 409);
    assert.match(fs.readFileSync(csvPath(root, ['employees']), 'utf8'), /e10/);

    await post('/api/dirty', { dirty: true });
    assert.equal(server.dirty(), true);
  } finally {
    await server.close();
  }
});

test('web: a request with another Host header is refused (DNS rebinding)', async () => {
  const { root } = workspace();
  const assets = fs.mkdtempSync(path.join(os.tmpdir(), 'firerow-assets-'));
  fs.writeFileSync(path.join(assets, 'index.html'), '');
  const server = await serveEditor({ root, segs: ['employees'], assets });
  try {
    const { port } = new URL(server.url);
    const http = await import('node:http');
    const status = await new Promise<number>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/', headers: { Host: `evil.example:${port}` } }, (res) => { res.resume(); resolve(res.statusCode!); }).on('error', reject);
    });
    assert.equal(status, 403);
  } finally {
    await server.close();
  }
});
