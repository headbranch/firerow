// The editor's view of several collections at once: one grid whose rows are identified by
// their document path (like the `_path` column of `firerow edit`'s sheet), saved back into
// each collection's own CSV.
//
// With `documents`, only those documents are in the grid (from one collection or several):
// their rows can't be added, removed or moved, and saving leaves every other row of their
// collections with the values it had, as `firerow edit <collection>/<id>` does.
//
// Cells keep their CSV text, so nothing is re-encoded on the way through. The exception is a
// field whose type differs between the collections: the grid shows it as a mixed (JSON) column,
// and on save each collection gets its values back in its own type where they still fit it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decodeCell, encodeCell, encodeGuessed, formatHeader, guessCell, inferColumnType, type Column, type FieldType, type PValue } from '../codec.js';
import { isOpen, readConflicts } from '../conflicts.js';
import { computePlan, CONFLICT_START, PlanError, type Plan } from '../diff.js';
import { csvPath } from '../paths.js';
import { findMoves, fits } from '../sheet.js';
import type { Snapshot } from '../snapshot.js';
import { ID_COLUMN, parseCsv, rowsToCsv, writeCsv, type Table } from '../table.js';
import type { CheckResult, Problem, SaveResult, Sheet, SheetColumn, SheetConflict, SheetEdit, SheetRow } from './protocol.js';
import { byRow, checkCells, checkShape, duplicates, fileHash, hashBytes, idProblem, planProblems, readSnapshotOf, summarize, type Reuse } from './sheet.js';

/** One collection as loaded. */
interface Part {
  name: string;
  segs: string[];
  file: string;
  /** The CSV relative to the workspace root, with "/" separators. */
  rel: string;
  snap: Snapshot;
  table: Table;
  hash: string;
  /** Fields in the snapshot. */
  pulled: Set<string>;
}

/** How a collection stores a field: its type, and whether each value's type is guessed instead. */
interface Own { type: FieldType; bare: boolean; guessed: boolean }

const ownKey = (o: Own) => (o.guessed ? 'auto' : o.type);

/** Saving was refused before anything was written (the sheet can't be split into the CSVs). */
export class SaveRefused extends Error {}

/** A row of the edit, assigned to its collection. */
interface PartRow { id: string; cells: string[]; line: number }

/** A cell read as a value, or kept as its text when it can't be read (a problem the editor shows). */
interface Value { v?: PValue; raw?: string }

/** Rows outside a documents sheet get lines from here, so their problems aren't taken for a sheet row's. */
const OTHER_LINE = 1_000_000;

export class MultiSheet {
  /** The collections as last read from disk: what edits are split against. */
  private parts?: Part[];
  /** Fields whose type differs between the collections, shown as mixed. */
  private merged = new Set<string>();
  /** Whether a field's values are guessed in the grid (a bare header on a field not pulled). */
  private guessed = new Map<string, boolean>();

  constructor(
    readonly root: string,
    readonly collections: string[][],
    /** What was asked for, shown as the sheet's title. */
    readonly label: string,
    readonly projectId?: string,
    /** Only these documents, by collection: a documents sheet. */
    readonly documents?: Map<string, Set<string>>,
  ) {}

  /** The documents a documents sheet edits, by path. */
  private named(): Set<string> {
    return new Set([...this.documents ?? []].flatMap(([c, ids]) => [...ids].map((id) => `${c}/${id}`)));
  }

  get names(): string[] { return this.collections.map((s) => s.join('/')); }

  /** One hash over every collection's CSV: it changes when any of them does. */
  hash(): string {
    return combine(this.collections.map((segs) => [segs.join('/'), fileHash(csvPath(this.root, segs))]));
  }

  private read(): Part[] {
    const parts = this.collections.map((segs): Part => {
      const name = segs.join('/');
      const snap = readSnapshotOf(this.root, segs);
      const file = csvPath(this.root, segs);
      if (!fs.existsSync(file)) throw new Error(`${path.relative(this.root, file)} not found. Run firerow pull ${name} again.`);
      const bytes = fs.readFileSync(file);
      const rel = path.relative(this.root, file).split(path.sep).join('/');
      return { name, segs, file, rel, snap, table: parseCsv(bytes, rel), hash: hashBytes(bytes), pulled: new Set(snap.columns.map((c) => c.field)) };
    });
    this.merged.clear();
    this.guessed.clear();
    for (const [field, owns] of owners(parts)) {
      const kinds = new Set([...owns.values()].map(ownKey));
      if (kinds.size > 1) this.merged.add(field);
      this.guessed.set(field, kinds.size === 1 && [...owns.values()][0].guessed);
    }
    this.parts = parts;
    return parts;
  }

  load(): Sheet {
    const parts = this.read();
    const columns: SheetColumn[] = [...owners(parts)].map(([field, owns]) => {
      const isNew = !parts.some((p) => p.pulled.has(field));
      if (this.merged.has(field)) return { field, type: 'any', bare: false, isNew, guessed: false };
      const all = [...owns.values()];
      return { field, type: all[0].type, bare: all.every((o) => o.bare), isNew, guessed: all[0].guessed };
    });
    const encode = (c: SheetColumn, v: PValue | undefined) => (c.guessed ? encodeGuessed(v) : encodeCell(v, c.type));

    const rows: SheetRow[] = [];
    const pulled: Record<string, string[]> = {};
    const conflicts: SheetConflict[] = [];
    for (const p of parts) {
      const at = columns.map((c) => p.table.columns.findIndex((x) => x.field === c.field));
      const own = (j: number) => ownOf(p, p.table.columns[at[j]].field)!;
      // A field this collection's CSV doesn't have is blank as pulled too: it isn't being changed here.
      const wanted = this.documents?.get(p.name);
      for (const id of wanted ?? []) {
        if (!p.table.rows.some((r) => r.id === id)) throw new Error(`${p.name}/${id} isn't in ${p.rel}. Pull it first: firerow pull ${p.name}/${id}`);
      }
      for (const d of p.snap.docs) {
        if (!wanted || wanted.has(d.id)) pulled[`${p.name}/${d.id}`] = columns.map((c, j) => (at[j] < 0 ? '' : encode(c, d.fields[c.field])));
      }
      const inCsv = new Set<string>();
      for (const r of p.table.rows) {
        if (r.id) inCsv.add(r.id);
        if (this.documents && !wanted?.has(r.id)) continue;
        const cells = at.map((k, j) => (k < 0 ? '' : this.merged.has(columns[j].field) ? toMixed(r.cells[k], own(j)) : r.cells[k]));
        rows.push({ id: `${p.name}/${r.id}`, cells, status: r.id && pulled[`${p.name}/${r.id}`] ? 'kept' : 'new' });
      }
      if (!this.documents) for (const d of p.snap.docs) if (!inCsv.has(d.id)) rows.push({ id: `${p.name}/${d.id}`, cells: pulled[`${p.name}/${d.id}`], status: 'deleted' });
      for (const c of readConflicts(this.root, p.segs)) {
        const col = columns.find((x) => x.field === c.field);
        if (col && isOpen(p.table, c) && (!wanted || wanted.has(c.id))) conflicts.push({ id: `${p.name}/${c.id}`, field: c.field, local: encode(col, c.local), remote: encode(col, c.remote) });
      }
    }

    return {
      collection: this.label,
      file: parts.length === 1 ? parts[0].rel : `${parts.length} CSV files`,
      projectId: this.projectId,
      // The oldest pull, so the age shown is never better than the truth.
      pulledAt: parts.map((p) => p.snap.pulledAt).sort()[0],
      partial: parts.some((p) => !!p.snap.partial),
      columns,
      rows,
      pulled,
      hash: combine(parts.map((p) => [p.name, p.hash])),
      conflicts,
      collections: parts.map((p) => ({ name: p.name, file: p.rel })),
      ...(this.documents && { documents: true }),
    };
  }

  /** Assign each row to its collection by its path. */
  private split(edit: SheetEdit): { rows: Map<string, PartRow[]>; problems: Problem[] } {
    const parts = this.parts ?? this.read();
    const rows = new Map(parts.map((p) => [p.name, [] as PartRow[]]));
    const problems: Problem[] = [];
    const named = this.documents && this.named();
    const seen = new Set<string>();
    edit.rows.forEach((r, row) => {
      const at = parsePath(r.id);
      if (typeof at === 'string') { problems.push({ row, message: at }); return; }
      if (named) {
        const p = `${at.collection}/${at.id}`;
        if (!at.id || !named.has(p)) {
          problems.push({ row, message: 'This sheet only edits the documents you opened, so it can\'t add documents or change their paths.' });
          return;
        }
        if (seen.has(p)) return; // reported as used twice
        seen.add(p);
      }
      const into = rows.get(at.collection);
      if (!into) {
        const names = parts.map((p) => p.name);
        problems.push({ row, message: `${at.collection} isn't one of the collections open here (${names.slice(0, 3).join(', ')}${names.length > 3 ? `, and ${names.length - 3} more` : ''}).` });
        return;
      }
      const bad = idProblem(at.id);
      if (bad) { problems.push({ row, message: bad }); return; }
      into.push({ id: at.id, cells: r.cells, line: row + 2 });
    });
    for (const p of named ?? []) {
      if (!seen.has(p)) problems.push({ message: `${p} is missing from the sheet. This sheet can't delete documents: delete it in the full collection instead.` });
    }
    return { rows, problems };
  }

  /** A collection's CSV for the edit: its own columns in their order, then new ones it has values for. */
  private partTable(p: Part, rows: PartRow[], edit: SheetEdit, gainsEmpty: Set<string>): { table: Table; text: string } {
    const index = new Map(edit.columns.map((c, j) => [c.field, j]));
    const hasValues = (j: number) => rows.some((r) => r.cells[j] !== '');
    const fields = [
      ...p.table.columns.map((c) => c.field).filter((f) => index.has(f)),
      ...edit.columns.map((c) => c.field).filter((f) => !p.table.columns.some((c) => c.field === f) && (hasValues(index.get(f)!) || gainsEmpty.has(f))),
    ];
    const columns: Column[] = [];
    const untyped = new Set<string>();
    const cellsOf: string[][] = rows.map(() => []);
    for (const field of fields) {
      const j = index.get(field)!;
      const sc = edit.columns[j];
      const own = ownOf(p, field);
      let col: Column;
      let bare: boolean;
      let texts = rows.map((r) => r.cells[j]);
      if (this.merged.has(field) && sc.type === 'any' && !sc.bare) {
        // Still the mixed column the collections' differing types were shown as: back to this collection's own type.
        ({ col, bare, texts } = fromMixed(field, texts, own));
      } else {
        col = { field, type: sc.type };
        // A pulled field's untyped header reads as text: keep it untyped while it stays text.
        bare = sc.bare || (!!own && own.bare && !own.guessed && own.type === sc.type);
      }
      columns.push(col);
      if (bare) untyped.add(field);
      texts.forEach((t, i) => cellsOf[i].push(t));
    }
    const header = [ID_COLUMN, ...columns.map((c) => formatHeader(c, untyped.has(c.field)))];
    return {
      table: { columns, rows: rows.map((r, i) => ({ id: r.id, cells: cellsOf[i], line: r.line })), untyped },
      text: rowsToCsv([header, ...rows.map((r, i) => [r.id, ...cellsOf[i]])]),
    };
  }

  /** Every collection's CSV for the edit. */
  private tables(edit: SheetEdit, rows: Map<string, PartRow[]>): Map<Part, { table: Table; text: string }> {
    const parts = this.parts!;
    // A field no collection has values for would be in no CSV at all: every collection gets it, empty.
    const gainsEmpty = new Set(edit.columns.filter((c, j) => !parts.some((p) => p.table.columns.some((x) => x.field === c.field))
      && !edit.rows.some((r) => r.cells[j] !== '')).map((c) => c.field));
    return new Map(parts.map((p) => [p, this.documents
      ? this.documentsTable(p, rows.get(p.name)!, edit, gainsEmpty)
      : this.partTable(p, rows.get(p.name)!, edit, gainsEmpty)]));
  }

  /**
   * A collection's CSV for a documents sheet: every row it had, with the edited documents' values
   * replaced. Values, not text, are what's kept, so a type changed in the grid only changes how the
   * edited cells are read; a column changes type only when its values no longer fit it.
   */
  private documentsTable(p: Part, edited: PartRow[], edit: SheetEdit, gainsEmpty: Set<string>): { table: Table; text: string } {
    const byId = new Map(edited.map((r) => [r.id, r]));
    const readers = edit.columns.map((c) => (c.bare && (this.guessed.get(c.field) ?? true) ? guessCell : (t: string) => decodeCell(t, c.type)));
    const own = p.table.columns;
    const rows = p.table.rows.map((r) => {
      const e = byId.get(r.id);
      const values = new Map<string, Value>();
      // An edited document keeps only the fields still in the grid: one removed or renamed there is gone from it.
      if (e) edit.columns.forEach((c, j) => values.set(c.field, readValue(e.cells[j], readers[j])));
      else own.forEach((c, k) => values.set(c.field, readValue(r.cells[k], ownReader(ownOf(p, c.field)!))));
      return { id: r.id, line: e ? e.line : OTHER_LINE + r.line, values };
    });
    const has = (f: string) => rows.some((r) => { const x = r.values.get(f); return !!(x?.v || x?.raw); });
    const fields = [
      ...own.map((c) => c.field),
      ...edit.columns.map((c) => c.field).filter((f) => !own.some((c) => c.field === f) && (has(f) || gainsEmpty.has(f))),
    ];

    const columns: Column[] = [];
    const untyped = new Set<string>();
    const cellsOf: string[][] = rows.map(() => []);
    for (const field of fields) {
      const values = rows.flatMap((r) => { const v = r.values.get(field)?.v; return v ? [v] : []; });
      const o = ownOf(p, field);
      const sc = edit.columns.find((c) => c.field === field);
      let type: FieldType;
      let bare = false;
      let enc: (v: PValue) => string;
      if (o?.guessed || (!o && sc && sc.bare && (this.guessed.get(field) ?? true))) {
        type = 'string'; bare = true; enc = encodeGuessed;
      } else {
        const wanted = o?.type ?? sc?.type ?? 'string';
        type = fits(wanted, values) ? wanted : inferColumnType(new Set(values.map((v) => v.t)));
        bare = type === wanted && (o ? o.bare : !!sc?.bare);
        enc = (v) => encodeCell(v, type);
      }
      columns.push({ field, type });
      if (bare) untyped.add(field);
      rows.forEach((r, i) => {
        const x = r.values.get(field);
        cellsOf[i].push(x?.raw ?? (x?.v ? enc(x.v) : ''));
      });
    }
    const header = [ID_COLUMN, ...columns.map((c) => formatHeader(c, untyped.has(c.field)))];
    return {
      table: { columns, rows: rows.map((r, i) => ({ id: r.id, cells: cellsOf[i], line: r.line })), untyped },
      text: rowsToCsv([header, ...rows.map((r, i) => [r.id, ...cellsOf[i]])]),
    };
  }

  check(edit: SheetEdit, reuse?: Reuse): CheckResult {
    const problems: Problem[] = [...checkShape(edit)];
    if (problems.length) return { problems };
    const { rows, problems: paths } = this.split(edit);
    // A bare header on a field new to the grid has its values guessed, as it would in its CSV.
    problems.push(...byRow(paths, checkCells(edit, edit.columns.map((c) => c.bare && (this.guessed.get(c.field) ?? true)), reuse)));
    // Several new rows can each ask for an automatic id ("<collection>/").
    problems.push(...duplicates(edit, (id) => (id.endsWith('/') ? undefined : id.replace(/\\/g, '/')), 'Document path'));
    if (problems.length) return { problems };

    const plans: { name: string; snap: Snapshot; plan: Plan }[] = [];
    for (const [p, { table }] of this.tables(edit, rows)) {
      try {
        plans.push({ name: p.name, snap: p.snap, plan: computePlan(p.snap, table) });
      } catch (e) {
        if (!(e instanceof PlanError)) throw e;
        // Each collection's table keeps the sheet's line numbers, so these point at the right rows.
        // Rows not in a documents sheet are named by their line in the collection's CSV.
        problems.push(...planProblems(e).map((x) => (x.row !== undefined && x.row + 2 >= OTHER_LINE
          ? { message: `${p.rel}, line ${x.row + 2 - OTHER_LINE}: ${x.message}` } : x)));
      }
    }
    problems.push(...findMoves(plans).map((message) => ({ message: message.charAt(0).toUpperCase() + message.slice(1) })));
    if (problems.length) return { problems };
    return { problems: [], plan: summarize(plans.map((x) => x.plan)) };
  }

  /** Write the CSVs whose text changed. Cells with problems are written as they are, as with one collection. */
  save(edit: SheetEdit): SaveResult {
    if (!this.parts) this.read();
    const { rows, problems } = this.split(edit);
    if (problems.length) {
      const shown = problems.slice(0, 3).map((p) => (p.row !== undefined ? `Row ${p.row + 1}: ${p.message}` : p.message));
      throw new SaveRefused(`Can't tell which collection ${problems.length === 1 ? 'a row belongs' : 'some rows belong'} to, so nothing was saved. `
        + `Fix the path${problems.length === 1 ? '' : 's'} first.\n${shown.join('\n')}${problems.length > 3 ? `\n…and ${problems.length - 3} more` : ''}`);
    }
    const files: string[] = [];
    for (const [p, { text }] of this.tables(edit, rows)) {
      if (fs.readFileSync(p.file).toString('utf8') === text) continue;
      writeCsv(p.file, text);
      files.push(p.rel);
    }
    // What's on disk now is what the next edit is split against.
    this.read();
    return { hash: this.hash(), files };
  }
}

/** Each field in the collections' CSVs (in order of first appearance), with how each collection stores it. */
function owners(parts: Part[]): Map<string, Map<string, Own>> {
  const out = new Map<string, Map<string, Own>>();
  for (const p of parts) {
    for (const c of p.table.columns) {
      if (!out.has(c.field)) out.set(c.field, new Map());
      out.get(c.field)!.set(p.name, ownOf(p, c.field)!);
    }
  }
  return out;
}

function ownOf(p: Part, field: string): Own | undefined {
  const c = p.table.columns.find((x) => x.field === field);
  if (!c) return undefined;
  const bare = !!p.table.untyped?.has(field);
  return { type: c.type, bare, guessed: bare && !p.pulled.has(field) };
}

const ownReader = (o: Own) => (o.guessed ? guessCell : (t: string) => decodeCell(t, o.type));

function readValue(text: string, read: (t: string) => PValue | undefined): Value {
  if (text === '') return {};
  if (text.trimStart().startsWith(CONFLICT_START)) return { raw: text };
  try { return { v: read(text) }; } catch { return { raw: text }; }
}

/** A cell of a collection's own column, as JSON for a mixed column. Text that can't be read is kept as it is (and flagged). */
function toMixed(text: string, own: Own): string {
  if (text === '' || text.trimStart().startsWith(CONFLICT_START)) return text;
  try {
    return encodeCell(own.guessed ? guessCell(text) : decodeCell(text, own.type), 'any');
  } catch {
    return text;
  }
}

/** A mixed column's cells, back in the collection's own type where every value still fits it. */
function fromMixed(field: string, texts: string[], own: Own | undefined): { col: Column; bare: boolean; texts: string[] } {
  const read = texts.map((t): { v?: PValue; raw?: string } => {
    if (t === '') return {};
    if (t.trimStart().startsWith(CONFLICT_START)) return { raw: t };
    try { return { v: guessCell(t) }; } catch { return { raw: t }; }
  });
  const values = read.flatMap((x) => (x.v ? [x.v] : []));
  const write = (enc: (v: PValue) => string) => read.map((x) => x.raw ?? (x.v ? enc(x.v) : ''));
  if (own?.guessed) return { col: { field, type: own.type }, bare: true, texts: write(encodeGuessed) };
  if (own && fits(own.type, values)) return { col: { field, type: own.type }, bare: own.bare, texts: write((v) => encodeCell(v, own.type)) };
  const type = values.length ? inferColumnType(new Set(values.map((v) => v.t))) : 'any';
  return { col: { field, type }, bare: false, texts: write((v) => encodeCell(v, type)) };
}

/** A row's path: its collection and id ("" for an automatic id), or what's wrong with it. */
export function parsePath(text: string): { collection: string; id: string } | string {
  const t = text.trim().replace(/\\/g, '/');
  if (!t) return 'Give the document a path: <collection>/<id>, or <collection>/ for an automatic id.';
  const auto = t.endsWith('/');
  const body = t.replace(/\/+$/, '');
  if (auto) return { collection: body, id: '' };
  const i = body.lastIndexOf('/');
  if (i <= 0) return `"${t}" isn't a document path: use <collection>/<id>, or <collection>/ for an automatic id.`;
  return { collection: body.slice(0, i), id: body.slice(i + 1) };
}

function combine(hashes: [string, string][]): string {
  return crypto.createHash('sha1').update(hashes.map(([n, h]) => `${n}\0${h}`).join('\n')).digest('hex');
}
