// Everything the editor knows: the sheet, the server's checks, and what the user is doing.
// Components read it through useEditor() and re-render when it changes.
import { useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { api, ApiError, Offline } from './api';
import { matches, type Filter } from './filters';
import { isChanged, Model, Problems, type Col, type Row } from './model';
import type { FieldType, PlanSummary, Sheet } from './protocol';

export const ID = -1; // the _id column

export interface Editing { key: number; col: number; start: string; text: string }

export class EditorStore {
  model = new Model();
  sheet?: Sheet;
  hash = '';
  problems = new Problems();
  plan?: PlanSummary;
  checking = false;

  sel?: { key: number; col: number };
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
    const key = `${this.model.version}|${this.q}|${this.onlyChanged}|${this.problems.count}|${this.checkSeq}|${JSON.stringify(this.filters)}`;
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
    return col === ID ? r.status === 'new' : true;
  }

  // ---------- selection and editing ----------

  select(key: number, col: number, scroll = true): void {
    if (this.editing && (this.editing.key !== key || this.editing.col !== col)) this.commitEdit(false);
    this.sel = { key, col };
    this.armed = true;
    if (scroll) this.scrollSeq++;
    this.emit();
    if (!this.editing) this.focusGrid();
  }

  move(dRow: number, dCol: number): void {
    const shown = this.shown();
    if (!shown.length) return;
    if (!this.sel) { this.select(shown[0].key, this.visibleCols()[0] ?? ID); return; }
    const cols = [ID, ...this.visibleCols()];
    let i = Math.max(0, shown.findIndex((r) => r.key === this.sel!.key));
    let k = Math.max(0, cols.indexOf(this.sel.col));
    k += dCol;
    if (k >= cols.length) { k = 0; i++; } else if (k < 0) { k = cols.length - 1; i--; }
    i = Math.max(0, Math.min(shown.length - 1, i + dRow));
    this.select(shown[i].key, cols[k]);
  }

  startEdit(typed?: string): void {
    if (!this.sel) return;
    const r = this.model.row(this.sel.key);
    if (!r || !this.canEdit(r, this.sel.col)) {
      if (r?.status === 'deleted') toast('Restore the document first to edit it.');
      else if (r && this.sel.col === ID) toast('Ids of documents already in Firestore can\'t be changed.');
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
    if (this.editing) this.commitEdit(false);
    this.q = '';
    const r = this.model.addRow();
    this.changed();
    this.select(r.key, ID);
    this.startEdit();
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
      const result = await api.check(this.model.toEdit(rows));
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
      const res = await api.save({ ...this.model.toEdit(), hash: this.hash });
      this.hash = res.hash;
      this.model.markSaved();
      this.outside = false;
      this.changed();
      const n = this.problems.count;
      toast.success(n
        ? `Saved to ${this.sheet?.file}. Fix the ${n} problem${n === 1 ? '' : 's'} before pushing.`
        : `Saved to ${this.sheet?.file}. Run firerow push when you're ready.`);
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
      if (!this.model.dirty && !this.editing) await this.load('Reloaded: the CSV was changed by another program.');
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
