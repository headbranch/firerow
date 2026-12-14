// Everything the editor knows: the sheet, the server's checks, and what the user is doing.
// Components read it through useEditor() and re-render when it changes.
import { useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { api, ApiError, Offline } from './api';
import { matches, sortCompare, type Filter, type Sort } from './filters';
import { fieldNameError, isChanged, Model, Problems, type Col, type Row } from './model';
import type { FieldType, PlanSummary, Sheet, SheetConflict } from './protocol';

export const ID = -1; // the _id column

const isStale = (e: unknown) => e instanceof ApiError && e.status === 409 && e.body.stale === true;

export interface Editing { key: number; col: number; start: string; text: string }

/** Start of a conflict marker a merging pull writes into a cell. */
export const CONFLICT_START = '<<<<<<<';

/** A block of selected cells: rows as shown, columns as shown (ID first). */
export interface Range { rows: Row[]; cols: number[]; keys: Set<number>; colSet: Set<number> }

export class EditorStore {
  model = new Model();
  sheet?: Sheet;
  hash = '';
  problems = new Problems();
  plan?: PlanSummary;
  checking = false;

  sel?: { key: number; col: number };
  /** Where a range selection started (Shift+arrows, Shift+click); the range runs to `sel`. */
  anchor?: { key: number; col: number };
  sort?: Sort;
  /** Merge conflicts by "id\0field". */
  conflicts = new Map<string, SheetConflict>();
  /** The selection came from the user (not the default one), so clicking it again edits. */
  armed = false;
  editing?: Editing;
  q = '';
  onlyChanged = false;
  hidden = new Set<string>();
  /** Column filters; a row is shown when it matches all of them. */
  filters: Filter[] = [];
  /** The field whose filter panel is open. */
  filterOpen?: string;
  changesOpen = true;
  offline = false;
  /** The CSV was changed by another program while there were unsaved edits. */
  outside = false;
  /** Bumped when the selection should be scrolled into view. */
  scrollSeq = 0;
  /** Set by the grid: puts keyboard focus back on it. */
  focusGrid: () => void = () => undefined;

  private version = 0;
  private listeners = new Set<() => void>();
  subscribe = (l: () => void) => { this.listeners.add(l); return () => this.listeners.delete(l); };
  getVersion = () => this.version;
  emit(): void { this.version++; for (const l of this.listeners) l(); }

  // ---------- derived ----------

  private shownCache: Row[] = [];
  private shownFor = '';

  /** Rows shown, after search and "changed rows only". */
  shown(): Row[] {
    const key = `${this.model.version}|${this.q}|${this.onlyChanged}|${this.problems.count}|${this.checkSeq}|${JSON.stringify(this.filters)}|${JSON.stringify(this.sort)}`;
    if (key !== this.shownFor) {
      this.shownFor = key;
      const q = this.q.trim().toLowerCase();
      const filters = this.filters.flatMap((f) => {
        const j = this.model.cols.findIndex((c) => c.field === f.field);
        return j < 0 ? [] : [{ j, col: this.model.cols[j], f }];
      });
      this.shownCache = this.model.rows.filter((r) => (!this.onlyChanged || this.rowChanged(r))
        && filters.every(({ j, col, f }) => matches(col, r.cells[j], f))
        && (!q || r.id.toLowerCase().includes(q) || r.cells.some((c) => c.toLowerCase().includes(q))));
      const j = this.sort ? this.model.cols.findIndex((c) => c.field === this.sort!.field) : -1;
      if (j >= 0) {
        const col = this.model.cols[j], dir = this.sort!.dir;
        this.shownCache = [...this.shownCache].sort((a, b) => sortCompare(col, a.cells[j], b.cells[j], dir));
      }
    }
    return this.shownCache;
  }

  rowChanged(r: Row): boolean {
    return r.status !== 'kept' || r.cells.some((_, j) => isChanged(r, j)) || this.problems.byRow.has(r.key);
  }

  visibleCols(): number[] {
    return this.model.cols.flatMap((c, j) => (this.hidden.has(c.field) ? [] : [j]));
  }

  canEdit(r: Row, col: number): boolean {
    if (r.status === 'deleted') return false;
    return col === ID ? r.status === 'new' && !this.model.fixedRows : true;
  }

  // ---------- selection and editing ----------

  select(key: number, col: number, scroll = true, extend = false): void {
    if (this.editing && (this.editing.key !== key || this.editing.col !== col)) this.commitEdit(false);
    if (!extend || !this.sel) this.anchor = { key, col };
    else if (!this.anchor) this.anchor = this.sel;
    this.sel = { key, col };
    this.armed = true;
    if (scroll) this.scrollSeq++;
    this.emit();
    if (!this.editing) this.focusGrid();
  }

  move(dRow: number, dCol: number, extend = false): void {
    const shown = this.shown();
    if (!shown.length) return;
    if (!this.sel) { this.select(shown[0].key, this.visibleCols()[0] ?? ID); return; }
    const cols = [ID, ...this.visibleCols()];
    let i = Math.max(0, shown.findIndex((r) => r.key === this.sel!.key));
    let k = Math.max(0, cols.indexOf(this.sel.col));
    k += dCol;
    if (extend) k = Math.max(0, Math.min(cols.length - 1, k));
    else if (k >= cols.length) { k = 0; i++; } else if (k < 0) { k = cols.length - 1; i--; }
    i = Math.max(0, Math.min(shown.length - 1, i + dRow));
    this.select(shown[i].key, cols[k], true, extend);
  }

  /** The selected block, when more than one cell is selected. */
  range(): Range | undefined {
    if (!this.sel || !this.anchor || (this.sel.key === this.anchor.key && this.sel.col === this.anchor.col)) return undefined;
    const shown = this.shown();
    const cols = [ID, ...this.visibleCols()];
    const i0 = shown.findIndex((r) => r.key === this.anchor!.key), i1 = shown.findIndex((r) => r.key === this.sel!.key);
    const k0 = cols.indexOf(this.anchor.col), k1 = cols.indexOf(this.sel.col);
    if (i0 < 0 || i1 < 0 || k0 < 0 || k1 < 0) return undefined;
    const rows = shown.slice(Math.min(i0, i1), Math.max(i0, i1) + 1);
    const picked = cols.slice(Math.min(k0, k1), Math.max(k0, k1) + 1);
    return { rows, cols: picked, keys: new Set(rows.map((r) => r.key)), colSet: new Set(picked) };
  }

  /** Select every shown cell. */
  selectAll(): void {
    const shown = this.shown();
    const cols = [ID, ...this.visibleCols()];
    if (!shown.length) return;
    this.anchor = { key: shown[0].key, col: ID };
    this.sel = { key: shown[shown.length - 1].key, col: cols[cols.length - 1] };
    this.emit();
  }

  /** The selected cells, or just the selected one. */
  selection(): { rows: Row[]; cols: number[] } | undefined {
    const r = this.range();
    if (r) return r;
    const row = this.sel && this.model.row(this.sel.key);
    return row ? { rows: [row], cols: [this.sel!.col] } : undefined;
  }

  cellText(r: Row, col: number): string { return col === ID ? r.id : r.cells[col]; }

  /** Clear the selected cells (the fields are removed from those documents). */
  clearSelection(): void {
    const sel = this.selection();
    if (!sel) return;
    let skipped = 0;
    this.model.batch('clear', () => {
      for (const r of sel.rows) for (const col of sel.cols) {
        if (this.canEdit(r, col)) this.setCell(r.key, col, ''); else skipped++;
      }
    });
    this.changed();
    if (skipped && sel.rows.length * sel.cols.length > 1) toast(`${skipped} cell${skipped === 1 ? '' : 's'} left as they were (deleted rows, or ids of existing documents).`);
  }

  /** Copy the top row of the selection down to the rest of it. */
  fillDown(): void {
    const r = this.range();
    if (!r || r.rows.length < 2) { toast('Select cells in several rows first (Shift+arrows), then fill down.'); return; }
    const top = r.rows[0];
    this.model.batch('fill down', () => {
      for (const row of r.rows.slice(1)) for (const col of r.cols) {
        if (this.canEdit(row, col)) this.setCell(row.key, col, this.cellText(top, col));
      }
    });
    this.changed();
  }

  startEdit(typed?: string): void {
    if (!this.sel) return;
    const r = this.model.row(this.sel.key);
    if (!r || !this.canEdit(r, this.sel.col)) {
      if (r?.status === 'deleted') toast('Restore the document first to edit it.');
      else if (r && this.sel.col === ID) {
        toast(this.model.fixedRows ? 'Only these documents are open here, so their paths can\'t be changed.'
          : `${this.model.paths ? 'Paths' : 'Ids'} of documents already in Firestore can't be changed.`);
      }
      return;
    }
    const col = this.sel.col;
    const text = col === ID ? r.id : r.cells[col];
    this.editing = { key: r.key, col, start: text, text: typed ?? text };
    this.emit();
  }

  setEditText(text: string): void {
    if (!this.editing) return;
    this.editing = { ...this.editing, text };
    this.emit();
  }

  /** Write the editor's text (or `text`) into the sheet. */
  commitEdit(refocus = true, text?: string): void {
    const e = this.editing;
    if (!e) return;
    this.editing = undefined;
    const value = text ?? e.text;
    if (e.col === ID) this.model.setId(e.key, value.trim());
    else this.model.setCell(e.key, e.col, value);
    this.changed();
    if (refocus) this.focusGrid();
  }

  cancelEdit(): void {
    if (!this.editing) return;
    this.editing = undefined;
    this.emit();
    this.focusGrid();
  }

  setCell(key: number, col: number, text: string): void {
    if (col === ID) this.model.setId(key, text.trim()); else this.model.setCell(key, col, text);
  }

  addDocument(): void {
    if (this.model.fixedRows) return;
    if (this.editing) this.commitEdit(false);
    this.q = '';
    const r = this.model.addRow(this.newPathPrefix());
    this.changed();
    this.select(r.key, ID);
    this.startEdit();
  }

  /** With several collections, a new document starts in the selected row's collection. */
  private newPathPrefix(): string {
    const all = this.sheet?.collections;
    if (!all?.length) return '';
    const at = this.sel && this.model.row(this.sel.key);
    const id = at?.id.trim() ?? '';
    const own = all.filter((c) => id.startsWith(`${c.name}/`)).sort((a, b) => b.name.length - a.name.length)[0];
    return `${(own ?? all[0]).name}/`;
  }

  /** The id column's name: _id, or _path with several collections. */
  get idName(): string { return this.model.paths ? '_path' : '_id'; }

  /** Where saving writes, for messages. */
  where(files?: string[]): string {
    const list = files ?? this.sheet?.collections?.map((c) => c.file) ?? (this.sheet ? [this.sheet.file] : []);
    return list.length === 1 ? list[0] : `${list.length} CSV files`;
  }

  addField(name: string, type: FieldType | 'auto', fill: string): void {
    this.model.addColumn(name, type, fill);
    this.changed();
    const shown = this.shown();
    if (shown.length) this.select(shown[0].key, this.model.cols.length - 1);
    toast(`Added ${name}.`);
  }

  undo(redo: boolean): void {
    if (this.editing) { this.editing = undefined; }
    if (redo ? this.model.redo() : this.model.undo()) this.changed();
    else this.emit();
  }

  setSort(sort?: Sort): void {
    this.sort = sort;
    this.emit();
  }

  /** Rename a field; filters, hidden columns and sorting follow it. */
  renameField(col: number, name: string): string | undefined {
    const c = this.model.cols[col];
    if (name === c.field) return undefined;
    const problem = fieldNameError(name, this.model.cols.filter((x) => x !== c));
    if (problem) return problem;
    const old = c.field;
    this.model.renameColumn(col, name);
    this.filters = this.filters.map((f) => (f.field === old ? { ...f, field: name } : f));
    if (this.hidden.delete(old)) this.hidden.add(name);
    if (this.sort?.field === old) this.sort = { ...this.sort, field: name };
    this.changed();
    return undefined;
  }

  /** Change a field's type; refused when it would change what cells mean. */
  setFieldType(col: number, type: FieldType | 'auto'): void {
    const c = this.model.cols[col];
    // Guessing each value only applies to fields new since the pull; firerow reads a pulled field's bare header as text.
    if (type === 'auto' && c.pulledField) { toast.error(`${c.field} came from Firestore, so its values can't be guessed. Pick a type, or "mixed" for values of several types.`); return; }
    if (type === 'string') {
      // In a text column the cell null is the word "null", so nulls would quietly become text.
      const nulls = this.model.rows.filter((r) => r.status !== 'deleted' && r.cells[col].trim() === 'null').length;
      if (nulls && (c.type !== 'string' || c.guessed)) {
        toast.error(`${nulls} document${nulls === 1 ? ' has' : 's have'} null in ${c.field}, and a string column can't hold null (it would become the text "null"). Use "mixed" instead, or change those cells first.`);
        return;
      }
    }
    this.model.setColumnType(col, type);
    this.changed();
  }

  /** Documents (not deleted) that have a field. */
  countWithField(col: number): number {
    return this.model.rows.filter((r) => r.status !== 'deleted' && r.cells[col] !== '').length;
  }

  /** Remove a field from every document; a field added since the pull just goes away. */
  deleteField(col: number): void {
    const c = this.model.cols[col];
    if (!c.pulledField) {
      this.filters = this.filters.filter((f) => f.field !== c.field);
      if (this.sort?.field === c.field) this.sort = undefined;
      this.model.removeColumn(col);
      if (this.sel && this.sel.col >= this.model.cols.length) this.sel = { ...this.sel, col: this.model.cols.length - 1 };
      this.anchor = this.sel;
    } else {
      this.model.batch('delete field', () => {
        for (const r of this.model.rows) if (r.status !== 'deleted') this.model.setCell(r.key, col, '');
      });
    }
    this.changed();
  }

  /** The merge conflict in a cell, while it's still marked. */
  conflict(r: Row, col: number): SheetConflict | undefined {
    if (col === ID || !r.cells[col]?.trimStart().startsWith(CONFLICT_START)) return undefined;
    return this.conflicts.get(`${r.id}\0${this.model.cols[col].field}`);
  }

  /** Cells still marked as conflicts. */
  openConflicts(): { r: Row; col: number; c: SheetConflict }[] {
    const out: { r: Row; col: number; c: SheetConflict }[] = [];
    if (!this.conflicts.size) return out;
    for (const r of this.model.rows) r.cells.forEach((_, col) => { const c = this.conflict(r, col); if (c) out.push({ r, col, c }); });
    return out;
  }

  /** Resolve every open conflict with one side. */
  resolveAll(side: 'local' | 'remote'): void {
    const open = this.openConflicts();
    this.model.batch('resolve conflicts', () => { for (const { r, col, c } of open) this.model.setCell(r.key, col, c[side]); });
    this.changed();
    toast(`Resolved ${open.length} conflict${open.length === 1 ? '' : 's'} with ${side === 'local' ? 'your' : 'the Firestore'} value${open.length === 1 ? '' : 's'}.`);
  }

  setFilter(f: Filter): void {
    this.filters = [...this.filters.filter((x) => x.field !== f.field), f];
    this.emit();
  }

  clearFilter(field?: string): void {
    this.filters = field === undefined ? [] : this.filters.filter((x) => x.field !== field);
    this.emit();
  }

  /** Open a column's filter panel, showing the column first if it's hidden. */
  openFilter(field: string): void {
    this.hidden.delete(field);
    this.filterOpen = field;
    const j = this.model.cols.findIndex((c) => c.field === field);
    const first = this.shown()[0];
    if (first && j >= 0) { this.sel = { key: first.key, col: j }; this.scrollSeq++; }
    this.emit();
  }

  /** Show a row's cell, clearing whatever hides it. */
  reveal(r: Row | undefined, col: number): void {
    if (col !== ID) this.hidden.delete(this.model.cols[col].field);
    if (r && !this.shown().includes(r)) { this.q = ''; this.onlyChanged = false; this.filters = []; }
    const target = r ?? this.shown()[0];
    if (target) this.select(target.key, col);
  }

  // ---------- checking and saving ----------

  /** Call after every change to the sheet. */
  changed(): void {
    this.emit();
    this.scheduleCheck();
    this.notifyDirty();
  }

  private lastDirty = false;
  private notifyDirty(): void {
    if (this.model.dirty === this.lastDirty) return;
    this.lastDirty = this.model.dirty;
    api.dirty(this.lastDirty).catch(() => undefined);
  }

  private checkTimer?: number;
  private checkSeq = 0;
  scheduleCheck(): void {
    clearTimeout(this.checkTimer);
    this.checking = true;
    this.checkTimer = window.setTimeout(() => void this.runCheck(), 250);
  }

  async runCheck(): Promise<void> {
    const seq = ++this.checkSeq;
    const rows = this.model.savedRows();
    try {
      // A patch, unless the server has lost the sheet it's relative to (then the whole sheet).
      const result = await api.check(this.model.toPatch(rows)).catch((e) => (isStale(e) ? api.check(this.model.toEdit(rows)) : Promise.reject(e)));
      if (seq !== this.checkSeq) return;
      this.problems = new Problems(result.problems, rows.map((r) => r.key));
      this.plan = result.plan;
    } catch (e) {
      if (seq !== this.checkSeq) return;
      this.handleError(e);
    }
    this.checking = false;
    this.emit();
  }

  async save(): Promise<void> {
    if (this.editing) this.commitEdit(false);
    if (!this.model.dirty || this.offline) return;
    try {
      const res = await api.save({ ...this.model.toPatch(), hash: this.hash })
        .catch((e) => (isStale(e) ? api.save({ ...this.model.toEdit(), hash: this.hash }) : Promise.reject(e)));
      this.hash = res.hash;
      this.model.markSaved();
      this.outside = false;
      this.changed();
      const n = this.problems.count;
      const to = res.files.length ? `Saved to ${this.where(res.files)}` : 'Saved (the CSVs already had these values)';
      toast.success(n
        ? `${to}. Fix the ${n} problem${n === 1 ? '' : 's'} before pushing.`
        : `${to}. Run firerow push when you're ready.`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.body.hash) { this.outside = true; this.emit(); }
      this.handleError(e);
    }
  }

  async load(message?: string): Promise<void> {
    let sheet: Sheet;
    try {
      sheet = await api.sheet();
    } catch (e) {
      this.handleError(e);
      return;
    }
    this.sheet = sheet;
    this.hash = sheet.hash;
    this.model.load(sheet);
    this.conflicts = new Map((sheet.conflicts ?? []).map((c) => [`${c.id}\0${c.field}`, c]));
    this.anchor = undefined;
    this.editing = undefined;
    this.outside = false;
    for (const f of [...this.hidden]) if (!this.model.cols.some((c) => c.field === f)) this.hidden.delete(f);
    if (this.sel && !this.model.row(this.sel.key)) this.sel = undefined;
    if (!this.sel && this.model.rows.length) {
      this.sel = { key: this.model.rows[0].key, col: this.model.cols.length ? 0 : ID };
      this.armed = false;
    }
    this.emit();
    this.notifyDirty();
    await this.runCheck();
    if (message) toast(message);
  }

  /** Notice when another program changes the CSV. */
  async watchFile(): Promise<void> {
    if (!this.sheet) return;
    try {
      const now = (await api.hash()).hash;
      if (this.offline) { this.offline = false; this.emit(); }
      if (now === this.hash) return;
      if (!this.model.dirty && !this.editing) await this.load(`Reloaded: ${this.model.paths ? 'a CSV' : 'the CSV'} was changed by another program.`);
      else if (!this.outside) { this.outside = true; this.emit(); }
    } catch (e) {
      this.handleError(e);
    }
  }

  handleError(e: unknown): void {
    if (e instanceof Offline) {
      if (!this.offline) { this.offline = true; this.emit(); }
      return;
    }
    toast.error((e as Error).message);
  }
}

export const store = new EditorStore();

/** Re-render when the store changes. */
export function useEditor(): EditorStore {
  useSyncExternalStore(store.subscribe, store.getVersion);
  return store;
}

// ---------- shared helpers for showing cells ----------

export const isNullable = (c: Col) => c.type !== 'string' || c.guessed;
export const isJson = (c: Col) => c.type === 'array' || c.type === 'map' || c.type === 'any';
export const typeLabel = (c: Col) => (c.guessed ? 'auto' : c.type === 'any' ? 'mixed' : c.type);

export function hint(c: Col): string {
  switch (c.guessed ? 'auto' : c.type) {
    case 'auto': return 'Typed as you write it: true/false, numbers, dates and JSON become those types; anything else is text. Quote text that looks like a number: "0123".';
    case 'string': return 'Text, kept exactly as typed (leading zeros and long numbers too). The text null is just text here.';
    case 'number': return 'A number, like 42 or 3.14. Also NaN, Infinity.';
    case 'boolean': return 'true or false.';
    case 'timestamp': return 'An ISO date: 2024-05-01T09:30:00Z, or 2024-05-01. Up to 9 decimal places of seconds are kept.';
    case 'geopoint': return 'Latitude, longitude: 52.52, 13.40.';
    case 'reference': return 'A document path: users/alice.';
    case 'bytes': return 'Base64 text.';
    case 'array': return 'A JSON array: ["a", 1]. Tagged values like {"$timestamp": "…"} keep their types.';
    case 'map': return 'A JSON object: {"city": "Berlin"}.';
    case 'any': return 'Values of mixed types, written as JSON: "text", 42, true, {"$timestamp": "…"}.';
    default: return '';
  }
}

export function timeAgo(iso: string): string {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}
