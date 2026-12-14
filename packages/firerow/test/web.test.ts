import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { buildColumns, docsToCsv, writeCsv } from '../src/table.js';
import { csvPath, snapshotPath } from '../src/paths.js';
import { writeSnapshot, type Snapshot } from '../src/snapshot.js';
import type { SheetEdit, SheetPatch } from '../src/web/protocol.js';
import { serveEditor } from '../src/web/server.js';
import { asEdit, BadRequest, BaseSheet, checkEdit, editToCsv, expandPatch, loadSheet } from '../src/web/sheet.js';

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
    assert.equal((await get('/%E0%A4%A')).status, 404);
    // A rebuild while the server runs doesn't change the page it serves (it would talk to this server in a newer way).
    fs.writeFileSync(path.join(assets, 'index.html'), '<!doctype html><title>rebuilt</title>');
    assert.match(await (await get('/')).text(), /<title>t<\/title>/);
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

test('web: a patch checks the same as the whole sheet, reusing what it knows about unchanged rows', () => {
  const { root, snap } = workspace();
  // A cell already invalid in the file: its problem must still be found for an unchanged row.
  const first = asSaved(loadSheet(root, ['employees']));
  const salary = first.columns.findIndex((c) => c.field === 'salary');
  first.rows[2].cells[salary] = 'lots';
  writeCsv(csvPath(root, ['employees']), editToCsv(first));
  const sheet = loadSheet(root, ['employees']);
  const base = BaseSheet.of(sheet);
  const name = sheet.columns.findIndex((c) => c.field === 'name');

  // Row 0 unchanged, row 1 edited, row 2 unchanged; a new column; a new row at the end.
  const columns = [...base.columns, { field: 'level', type: 'number' as const, bare: false }];
  const from = [...base.columns.map((_, i) => i), -1];
  const row1 = [...base.rows[1].cells, 'oops'];
  row1[name] = 'Bo';
  const patch: SheetPatch = {
    base: sheet.hash, columns, from,
    rows: [[0, 1], { id: base.rows[1].id, cells: row1 }, [2, 1], { id: 'e09', cells: columns.map(() => '') }],
  };
  const { edit, reuse } = expandPatch(base, patch);
  assert.deepEqual(edit.rows.map((r) => r.id), ['e01', 'e02', 'e03', 'e09']);
  assert.equal(edit.rows[2].cells.at(-1), '');
  const viaPatch = checkEdit(snap, edit, reuse);
  assert.deepEqual(viaPatch, checkEdit(snap, structuredClone(edit)));
  assert.deepEqual(viaPatch.problems.map((p) => [p.row, p.col]), [[1, columns.length - 1], [2, salary]]);

  // A column read as another type: its cells' problems are worked out for that type.
  const asText = { ...patch, columns: columns.map((c, i) => (i === salary ? { ...c, type: 'string' as const } : c)) };
  const again = expandPatch(base, asText);
  assert.deepEqual(checkEdit(snap, again.edit, again.reuse), checkEdit(snap, structuredClone(again.edit)));

  // Runs that point past the loaded rows, or columns that don't line up, are refused.
  assert.throws(() => expandPatch(base, { ...patch, rows: [[2, 5]] }), BadRequest);
  assert.throws(() => expandPatch(base, { ...patch, from: [0] }), BadRequest);
});

test('web: the server takes patches, and says so when it no longer has the sheet they are based on', async () => {
  const { root } = workspace();
  const assets = fs.mkdtempSync(path.join(os.tmpdir(), 'firerow-assets-'));
  fs.writeFileSync(path.join(assets, 'index.html'), '<!doctype html><title>t</title>');
  const server = await serveEditor({ root, segs: ['employees'], assets });
  try {
    const base = server.url.replace(/\/#.*$/, '');
    const token = server.url.split('#t=')[1];
    const headers = { 'Content-Type': 'application/json', 'X-Firerow-Token': token };
    const post = (p: string, body: unknown) => fetch(base + p, { method: 'POST', body: JSON.stringify(body), headers });
    const sheet = await (await fetch(base + '/api/sheet', { headers })).json();
    const columns = sheet.columns.map((c: SheetEdit['columns'][number]) => ({ field: c.field, type: c.type, bare: c.bare }));
    const from = columns.map((_: unknown, i: number) => i);
    const cells = [...sheet.rows[0].cells];
    cells[columns.findIndex((c: { field: string }) => c.field === 'name')] = 'Ana Maria';
    const patch = { base: sheet.hash, columns, from, rows: [{ id: 'e01', cells }, [1, 2]] };

    const checked = await post('/api/check', patch);
    assert.equal(checked.status, 200);
    assert.deepEqual((await checked.json()).plan, { creates: 0, updates: 1, deletes: 0, droppedColumns: [], renames: [] });

    const stale = await post('/api/check', { ...patch, base: 'not-a-sheet' });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).stale, true);

    assert.equal((await post('/api/check', { ...patch, rows: [[1, 9]] })).status, 400);

    const saved = await post('/api/save', { ...patch, hash: sheet.hash });
    assert.equal(saved.status, 200);
    const text = fs.readFileSync(csvPath(root, ['employees']), 'utf8');
    assert.match(text, /^e01,.*Ana Maria/m);
    assert.equal(text.trim().split(/\r?\n/).length, 4);
  } finally {
    await server.close();
  }
});

test('web: the editor takes the next free port when its usual one is taken; an exact --port is refused instead', async () => {
  const { root } = workspace();
  const assets = fs.mkdtempSync(path.join(os.tmpdir(), 'firerow-assets-'));
  fs.writeFileSync(path.join(assets, 'index.html'), '<!doctype html><title>t</title>');
  // Something else already listens on the first port tried.
  const taken = net.createServer();
  await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', () => resolve()));
  const first = (taken.address() as net.AddressInfo).port;
  const servers: Awaited<ReturnType<typeof serveEditor>>[] = [];
  try {
    const a = await serveEditor({ root, segs: ['employees'], assets, firstPort: first });
    servers.push(a);
    const port = Number(new URL(a.url).port);
    assert.ok(port !== first, 'not the taken port');
    assert.equal((await fetch(a.url.replace(/#.*$/, ''))).status, 200);
    await assert.rejects(serveEditor({ root, segs: ['employees'], assets, port: first }), /Port \d+ is already in use/);
  } finally {
    for (const s of servers) await s.close();
    taken.close();
  }
});

test('web: the editor answers on localhost, 127.0.0.1 and ::1, and moves on when a port is taken on ::1 only', async (t) => {
  const { root } = workspace();
  const assets = fs.mkdtempSync(path.join(os.tmpdir(), 'firerow-assets-'));
  fs.writeFileSync(path.join(assets, 'index.html'), '<!doctype html><title>t</title>');
  const get = (host: string, port: number, hostHeader: string) => new Promise<number>((resolve, reject) => {
    http.get({ host, port, path: '/', headers: { Host: hostHeader } }, (res) => { res.resume(); resolve(res.statusCode!); }).on('error', reject);
  });
  // Some other program listens on ::1 only, at the first port tried.
  const taken = net.createServer();
  const ipv6 = await new Promise<boolean>((resolve) => {
    taken.once('error', () => resolve(false));
    taken.listen(0, '::1', () => resolve(true));
  });
  if (!ipv6) return t.skip('no IPv6 loopback on this machine');
  const first = (taken.address() as net.AddressInfo).port;
  const server = await serveEditor({ root, segs: ['employees'], assets, firstPort: first });
  try {
    const url = new URL(server.url);
    assert.equal(url.hostname, 'localhost');
    const port = Number(url.port);
    assert.notEqual(port, first, 'skipped the port taken on ::1');
    assert.equal(await get('127.0.0.1', port, `localhost:${port}`), 200);
    assert.equal(await get('::1', port, `localhost:${port}`), 200);
    assert.equal(await get('::1', port, `[::1]:${port}`), 200);
    assert.equal(await get('::1', port, `evil.example:${port}`), 403);
  } finally {
    await server.close();
    taken.close();
  }
});
