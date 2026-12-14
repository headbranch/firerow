// The sheet being edited: columns, rows, what was pulled, and undo/redo.
// Cells hold CSV text exactly as firerow writes it: "" means the field is missing,
// '""' is an empty string, and "null" is null (except in plain text columns).
import type { FieldType, Problem, Sheet, SheetColumn, SheetEdit, SheetPatch } from './protocol.js';

export interface Col extends SheetColumn {
  /** The field's name and type as pulled (undefined for a field added since). */
  pulledField?: string;
  pulledType?: FieldType;
  /** Index among the loaded sheet's columns (undefined for a column added in the editor). */
  base?: number;
}

export interface Row {
  /** Stable key for the editor; ids can be blank or change on new rows. */
  key: number;
  id: string;
  cells: string[];
  status: 'kept' | 'new' | 'deleted';
  /** Cells as pulled (kept and deleted rows), aligned with the columns. */
  pulled?: string[];
  /** Where the row was in the loaded CSV, with its id and cells then: lets edits be sent as a patch. */
  base?: { index: number; id: string; cells: string[] };
}

interface Op { redo(): void; undo(): void; label: string }

export class Model {
  cols: Col[] = [];
  rows: Row[] = [];
  private nextKey = 1;
  /** Rows in the sheet by key (a lookup per cell would be slow on big sheets). */
  private byKey = new Map<number, Row>();
  private history: Op[] = [];
  private at = 0;
  private savedAt = 0;
  /** The hash of the sheet as loaded: patches are relative to it. */
  baseHash = '';
  /** Several collections are open: rows are identified by document path, not id. */
  paths = false;
  /** Only some documents are open: rows can't be added, removed or given another path. */
  fixedRows = false;
  /** Bumped on every change, so views know to recompute. */
  version = 0;

  load(sheet: Sheet): void {
    this.cols = sheet.columns.map((c, i) => ({ ...c, pulledField: c.isNew ? undefined : c.field, pulledType: c.isNew ? undefined : c.type, base: i }));
    let inCsv = 0;
    this.rows = sheet.rows.map((r) => ({
      key: this.nextKey++, id: r.id, cells: [...r.cells], status: r.status,
      pulled: r.status !== 'new' ? sheet.pulled[r.id] : undefined,
      // Rows marked deleted when loaded are pulled documents missing from the CSV.
      base: r.status === 'deleted' ? undefined : { index: inCsv++, id: r.id, cells: r.cells },
    }));
    this.baseHash = sheet.hash;
    this.paths = !!sheet.collections;
    this.fixedRows = !!sheet.documents;
    this.byKey = new Map(this.rows.map((r) => [r.key, r]));
    this.history = [];
    this.at = this.savedAt = 0;
    this.version++;
  }

  get dirty(): boolean { return this.at !== this.savedAt; }
  markSaved(): void { this.savedAt = this.at; this.version++; }
  get canUndo(): boolean { return this.at > 0; }
  get canRedo(): boolean { return this.at < this.history.length; }

  undo(): string | undefined {
    if (!this.canUndo) return undefined;
    const op = this.history[--this.at];
    op.undo();
    this.version++;
    return op.label;
  }

  redo(): string | undefined {
    if (!this.canRedo) return undefined;
    const op = this.history[this.at++];
    op.redo();
    this.version++;
    return op.label;
  }

  private batching?: Op[];

  private run(op: Op): void {
    op.redo();
    if (this.batching) { this.batching.push(op); return; }
    this.record(op);
  }

  private record(op: Op): void {
    // A change after an undo drops what could be redone; if the saved state was there, it can't come back.
    if (this.savedAt > this.at) this.savedAt = -1;
    this.history.length = this.at;
    this.history.push(op);
    this.at++;
    this.version++;
  }

  /** Make every change `fn` makes one step for undo. */
  batch(label: string, fn: () => void): void {
    if (this.batching) { fn(); return; }
    const ops: Op[] = [];
    this.batching = ops;
    try { fn(); } finally { this.batching = undefined; }
    if (!ops.length) return;
    this.record({
      label,
      redo: () => { for (const o of ops) o.redo(); },
      undo: () => { for (const o of [...ops].reverse()) o.undo(); },
    });
  }

  row(key: number): Row | undefined { return this.byKey.get(key); }

  setCell(key: number, col: number, text: string): void {
    const r = this.row(key)!;
    const before = r.cells[col];
    if (before === text) return;
    this.run({ label: 'edit', redo: () => { r.cells[col] = text; }, undo: () => { r.cells[col] = before; } });
  }

  setId(key: number, id: string): void {
    const r = this.row(key)!;
    const before = r.id;
    if (before === id || r.status !== 'new') return;
    this.run({ label: 'id', redo: () => { r.id = id; }, undo: () => { r.id = before; } });
  }

  /** Add a new document; `id` starts it off (with several collections, its collection's path and "/"). */
  addRow(id = ''): Row {
    const r: Row = { key: this.nextKey++, id, cells: this.cols.map(() => ''), status: 'new' };
    this.run({ label: 'new document', redo: () => { this.rows.push(r); this.byKey.set(r.key, r); }, undo: () => { this.rows.splice(this.rows.indexOf(r), 1); this.byKey.delete(r.key); } });
    return r;
  }

  /** Delete a row: a pulled document is marked (and can be restored); a new one is dropped. */
  deleteRow(key: number): void {
    const r = this.row(key)!;
    if (r.status === 'kept') {
      this.run({ label: 'delete', redo: () => { r.status = 'deleted'; }, undo: () => { r.status = 'kept'; } });
    } else if (r.status === 'new') {
      const i = this.rows.indexOf(r);
      this.run({ label: 'delete', redo: () => { this.rows.splice(i, 1); this.byKey.delete(r.key); }, undo: () => { this.rows.splice(i, 0, r); this.byKey.set(r.key, r); } });
    }
  }

  restoreRow(key: number): void {
    const r = this.row(key)!;
    if (r.status !== 'deleted') return;
    this.run({ label: 'restore', redo: () => { r.status = 'kept'; }, undo: () => { r.status = 'deleted'; } });
  }

  /** Add a field; `fill` is the cell text every existing document gets ("" = no field). */
  addColumn(field: string, type: FieldType | 'auto', fill: string): void {
    const col: Col = type === 'auto'
      ? { field, type: 'string', bare: true, isNew: true, guessed: true }
      : { field, type, bare: false, isNew: true, guessed: false };
    this.run({
      label: 'add field',
      redo: () => {
        this.cols.push(col);
        for (const r of this.rows) {
          r.cells.push(r.status === 'deleted' ? '' : fill);
          r.pulled?.push('');
        }
      },
      undo: () => {
        this.cols.pop();
        for (const r of this.rows) { r.cells.pop(); r.pulled?.pop(); }
      },
    });
  }

  /** Rename a field: in the CSV, the column's header. */
  renameColumn(col: number, field: string): void {
    const c = this.cols[col];
    const before = c.field;
    if (before === field) return;
    this.run({ label: 'rename field', redo: () => { c.field = field; }, undo: () => { c.field = before; } });
  }

  /** Change a field's type. Cells keep their text; ones that don't fit the new type get flagged. */
  setColumnType(col: number, type: FieldType | 'auto'): void {
    const c = this.cols[col];
    const before = { type: c.type, bare: c.bare, guessed: c.guessed };
    const after = type === 'auto' ? { type: 'string' as const, bare: true, guessed: true } : { type, bare: false, guessed: false };
    if (before.type === after.type && before.guessed === after.guessed) return;
    this.run({ label: 'change type', redo: () => Object.assign(c, after), undo: () => Object.assign(c, before) });
  }

  /** Take a column out of the sheet (only fields added since the pull). */
  removeColumn(col: number): void {
    const c = this.cols[col];
    const saved = this.rows.map((r) => ({ r, cell: r.cells[col], pulled: r.pulled?.[col] }));
    this.run({
      label: 'remove field',
      redo: () => {
        this.cols.splice(col, 1);
        for (const r of this.rows) { r.cells.splice(col, 1); r.pulled?.splice(col, 1); }
      },
      undo: () => {
        this.cols.splice(col, 0, c);
        for (const { r, cell, pulled } of saved) { r.cells.splice(col, 0, cell); if (r.pulled) r.pulled.splice(col, 0, pulled ?? ''); }
      },
    });
  }

  /** Rows that stay in the CSV, in order; new rows left completely blank are skipped. */
  savedRows(): Row[] {
    return this.rows.filter((r) => r.status !== 'deleted' && !(r.status === 'new' && this.blankId(r.id) && r.cells.every((c) => c === '')));
  }

  /** An id that names no document yet: blank, or (with several collections) just a collection's path. */
  blankId(id: string): boolean {
    const t = id.trim();
    return !t || (this.paths && t.endsWith('/'));
  }

  /** The sheet as changes from the loaded one: rows left as they were are sent as runs of indexes. */
  toPatch(rows = this.savedRows()): SheetPatch {
    const from = this.cols.map((c) => c.base ?? -1);
    const out: SheetPatch['rows'] = [];
    let run: [number, number] | undefined;
    for (const r of rows) {
      const b = r.base;
      const same = b && r.id === b.id && r.cells.every((t, j) => t === (from[j] < 0 ? '' : b.cells[from[j]]));
      if (!same) { out.push({ id: r.id, cells: r.cells }); run = undefined; continue; }
      if (run && run[0] + run[1] === b.index) run[1]++;
      else { run = [b.index, 1]; out.push(run); }
    }
    return { base: this.baseHash, columns: this.toEdit([]).columns, from, rows: out };
  }

  toEdit(rows = this.savedRows()): SheetEdit {
    return {
      columns: this.cols.map((c) => ({ field: c.field, type: c.type, bare: c.bare })),
      rows: rows.map((r) => ({ id: r.id, cells: r.cells })),
    };
  }
}

/** A cell differs from what was pulled. */
export const isChanged = (r: Row, col: number) => r.status === 'kept' && r.pulled !== undefined && r.cells[col] !== r.pulled[col];

/** Problems from the server, keyed by row key, for the rows that were sent. */
export class Problems {
  byRow = new Map<number, { cells: Map<number, string>; row: string[] }>();
  general: string[] = [];
  count = 0;

  constructor(problems: Problem[] = [], sentKeys: number[] = []) {
    for (const p of problems) {
      this.count++;
      const key = p.row !== undefined ? sentKeys[p.row] : undefined;
      if (key === undefined) { this.general.push(p.message); continue; }
      let entry = this.byRow.get(key);
      if (!entry) this.byRow.set(key, entry = { cells: new Map(), row: [] });
      if (p.col !== undefined) entry.cells.set(p.col, p.message);
      else entry.row.push(p.message);
    }
  }

  cell(key: number, col: number): string | undefined { return this.byRow.get(key)?.cells.get(col); }
  row(key: number): string[] { return this.byRow.get(key)?.row ?? []; }
}

const RESERVED = /^__.*__$/;

/** Why a new field name can't be used, if it can't. */
export function fieldNameError(name: string, cols: Col[]): string | undefined {
  if (!name.trim()) return 'Give the field a name.';
  if (name !== name.trim()) return 'Field names can\'t start or end with spaces.';
  if (name === '_id') return '"_id" is the document id column.';
  if (RESERVED.test(name)) return 'Names like __name__ are reserved by Firestore.';
  if (name.includes(':')) return 'Field names can\'t contain ":" (the CSV header uses it for the type).';
  if (cols.some((c) => c.field === name)) return `There is already a field called "${name}".`;
  return undefined;
}
