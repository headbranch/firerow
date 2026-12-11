// The editor's view of one collection: load it from the CSV and snapshot, check edits
// with the same rules as `firerow push`, and write them back to the CSV.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CellError, decodeCell, encodeCell, encodeGuessed, FIELD_TYPES, formatHeader, guessCell, type Column } from '../codec.js';
import { CONFLICT_START, computePlan, PlanError } from '../diff.js';
import { isOpen, readConflicts, type SavedConflict } from '../conflicts.js';
import { csvPath, snapshotPath } from '../paths.js';
import type { Snapshot } from '../snapshot.js';
import { readSnapshot } from '../snapshot.js';
import { ID_COLUMN, parseCsv, rowsToCsv, type Table } from '../table.js';
import { cmd } from '../ui.js';
import type { CheckResult, Problem, Sheet, SheetColumn, SheetEdit, SheetRow } from './protocol.js';

export const hashBytes = (b: Buffer) => crypto.createHash('sha1').update(b).digest('hex');

export function fileHash(file: string): string {
  return fs.existsSync(file) ? hashBytes(fs.readFileSync(file)) : 'missing';
}

export function readSnapshotOf(root: string, segs: string[]): Snapshot {
  const snap = readSnapshot(snapshotPath(root, segs));
  if (!snap) throw new Error(`${segs.join('/')} hasn't been pulled. Run ${cmd(`firerow pull ${segs.join('/')}`)} first.`);
  return snap;
}

export function loadSheet(root: string, segs: string[], projectId?: string): Sheet {
  const snap = readSnapshotOf(root, segs);
  const file = csvPath(root, segs);
  if (!fs.existsSync(file)) throw new Error(`${path.relative(root, file)} not found. Run ${cmd(`firerow pull ${segs.join('/')}`)} again.`);
  const bytes = fs.readFileSync(file);
  const table = parseCsv(bytes, path.relative(root, file));
  return buildSheet(snap, table, {
    collection: segs.join('/'), file: path.relative(root, file).split(path.sep).join('/'), projectId, hash: hashBytes(bytes),
  }, readConflicts(root, segs).filter((c) => isOpen(table, c)));
}

export function buildSheet(snap: Snapshot, table: Table, about: Pick<Sheet, 'collection' | 'file' | 'projectId' | 'hash'>, saved: SavedConflict[] = []): Sheet {
  const pulledType = new Map(snap.columns.map((c) => [c.field, c.type]));
  const columns: SheetColumn[] = table.columns.map((c) => {
    const bare = !!table.untyped?.has(c.field);
    const isNew = !pulledType.has(c.field);
    return { field: c.field, type: c.type, bare, isNew, guessed: bare && isNew };
  });
  const encode = (col: SheetColumn, doc: Snapshot['docs'][number]) =>
    (col.guessed ? encodeGuessed(doc.fields[col.field]) : encodeCell(doc.fields[col.field], col.type));

  const pulled: Record<string, string[]> = {};
  for (const d of snap.docs) pulled[d.id] = columns.map((c) => encode(c, d));

  const inCsv = new Set<string>();
  const rows: SheetRow[] = table.rows.map((r) => {
    if (r.id) inCsv.add(r.id);
    return { id: r.id, cells: r.cells, status: r.id && pulled[r.id] ? 'kept' : 'new' };
  });
  for (const d of snap.docs) if (!inCsv.has(d.id)) rows.push({ id: d.id, cells: pulled[d.id], status: 'deleted' });

  // Each conflict's two values as cell text in its column (a value of another type comes out as JSON,
  // which the editor flags until the column's type allows it).
  const conflicts = saved.flatMap((c) => {
    const col = columns.find((x) => x.field === c.field);
    if (!col) return [];
    const text = (v: SavedConflict['local']) => (col.guessed ? encodeGuessed(v) : encodeCell(v, col.type));
    return [{ id: c.id, field: c.field, local: text(c.local), remote: text(c.remote) }];
  });

  return { ...about, pulledAt: snap.pulledAt, partial: !!snap.partial, columns, rows, pulled, conflicts };
}

/** The edited sheet as a Table, the way readCsv would read it once saved. */
export function editToTable(edit: SheetEdit): Table {
  return {
    columns: edit.columns.map((c) => ({ field: c.field, type: c.type })),
    rows: edit.rows.map((r, i) => ({ id: r.id.trim(), cells: r.cells, line: i + 2 })),
    untyped: new Set(edit.columns.filter((c) => c.bare).map((c) => c.field)),
  };
}

/** Check an edited sheet like `firerow push` would, pointing at the cell when a problem is in one. */
export function checkEdit(snap: Snapshot, edit: SheetEdit): CheckResult {
  const problems: Problem[] = [...checkShape(edit)];
  if (problems.length) return { problems };

  const pulledType = new Map(snap.columns.map((c) => [c.field, c.type]));
  edit.rows.forEach((r, row) => {
    const id = r.id.trim();
    if (id === '.' || id === '..') problems.push({ row, message: `Document id "${id}" isn't allowed.` });
    else if (/^__.*__$/.test(id)) problems.push({ row, message: `Ids like "${id}" are reserved by Firestore.` });
    else if (id.includes('/')) problems.push({ row, message: `Document id "${id}" can't contain "/".` });
    r.cells.forEach((text, col) => {
      const c = edit.columns[col];
      if (text.trimStart().startsWith(CONFLICT_START)) {
        problems.push({ row, col, message: 'Unresolved conflict from a merging pull: pick the value you want.' });
        return;
      }
      try {
        if (c.bare && !pulledType.has(c.field)) guessCell(text);
        else decodeCell(text, c.type);
      } catch (e) {
        if (e instanceof CellError) problems.push({ row, col, message: capitalize(e.message) + '.' });
        else throw e;
      }
    });
  });
  const seen = new Map<string, number>();
  edit.rows.forEach((r, row) => {
    const id = r.id.trim();
    if (!id) return;
    if (seen.has(id)) problems.push({ row, message: `Document id "${id}" is used twice.` });
    else seen.set(id, row);
  });
  if (problems.length) return { problems };

  try {
    const plan = computePlan(snap, editToTable(edit));
    return {
      problems: [],
      plan: {
        creates: plan.creates.length,
        updates: plan.updates.length,
        deletes: plan.deletes.length,
        droppedColumns: plan.droppedColumns.filter((d) => !plan.renames.some((r) => r.from === d.field)).map((d) => d.field),
        renames: plan.renames.map((r) => ({ from: r.from, to: r.to })),
      },
    };
  } catch (e) {
    if (!(e instanceof PlanError)) throw e;
    // Problems found only by the whole-sheet checks (like an edited _id): point at the row by line.
    return {
      problems: e.problems.map((message) => {
        const line = /^line (\d+)/.exec(message);
        return line ? { row: Number(line[1]) - 2, message: capitalize(message.replace(/^line \d+(, column "[^"]*")?: /, '')) } : { message };
      }),
    };
  }
}

/** Problems with the sheet's structure, which the editor itself should never produce. */
function checkShape(edit: SheetEdit): Problem[] {
  const problems: Problem[] = [];
  const fields = new Set<string>();
  for (const c of edit.columns) {
    if (!c.field.trim()) problems.push({ message: 'A column has no name.' });
    else if (c.field === ID_COLUMN) problems.push({ message: `"${ID_COLUMN}" is the id column; a field can't use that name.` });
    else if (fields.has(c.field)) problems.push({ message: `Column "${c.field}" appears twice.` });
    fields.add(c.field);
  }
  edit.rows.forEach((r, row) => {
    if (r.cells.length !== edit.columns.length) problems.push({ row, message: `Row has ${r.cells.length} cells for ${edit.columns.length} columns.` });
  });
  return problems;
}

export function editToCsv(edit: SheetEdit): string {
  const header = [ID_COLUMN, ...edit.columns.map((c) => formatHeader(c as Column, c.bare))];
  return rowsToCsv([header, ...edit.rows.map((r) => [r.id.trim(), ...r.cells])]);
}

/** A request body that isn't a sheet. */
export class BadRequest extends Error {}

/** Check that a request body has the shape of a SheetEdit before using it. */
export function asEdit<T extends SheetEdit>(body: unknown): T {
  const b = body as T;
  const str = (x: unknown) => typeof x === 'string';
  const ok = b && Array.isArray(b.columns) && Array.isArray(b.rows)
    && b.columns.every((c) => c && str(c.field) && (FIELD_TYPES as readonly string[]).includes(c.type) && typeof c.bare === 'boolean')
    && b.rows.every((r) => r && str(r.id) && Array.isArray(r.cells) && r.cells.every(str));
  if (!ok) throw new BadRequest('That is not a sheet.');
  return b;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
