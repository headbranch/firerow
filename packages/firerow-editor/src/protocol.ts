// What the local server and the browser editor send each other, as JSON.
// A copy of packages/firerow/src/web/protocol.ts: change both.
export type FieldType = 'string' | 'number' | 'boolean' | 'null' | 'timestamp' | 'geopoint' | 'reference' | 'bytes' | 'array' | 'map' | 'any';

export interface SheetColumn {
  field: string;
  type: FieldType;
  /** The header was written without a `:type` ("note" rather than "note:string"); kept that way on save. */
  bare: boolean;
  /** Not in the pulled snapshot: a field added since the pull. */
  isNew: boolean;
  /** A new bare column: each value's type is guessed (true → boolean, 42 → number…). */
  guessed: boolean;
}

export interface SheetRow {
  /** Document id; blank for a new document that gets an automatic id. */
  id: string;
  /** Cell text, aligned with the columns, exactly as in the CSV. "" means the field is missing. */
  cells: string[];
  /** kept: pulled and still in the CSV. new: not in the pull. deleted: pulled, but removed from the CSV. */
  status: 'kept' | 'new' | 'deleted';
}

export interface Sheet {
  /** The collection; with several, what was asked for (a pattern, or the names). */
  collection: string;
  /** The CSV, relative to the workspace root; with several collections, a description of them. */
  file: string;
  /**
   * Set when several collections are open at once. Rows are then identified by their document
   * path (`users/alice/orders/o1`, or `users/alice/orders/` for a new automatic id) instead of
   * their id, and each collection is saved back to its own CSV.
   */
  collections?: SheetFile[];
  /**
   * Only some documents are open (with `collections`): their rows can't be added, removed or
   * given another path, and the rest of each collection is left as it was.
   */
  documents?: boolean;
  projectId?: string;
  pulledAt: string;
  /** Only some of the collection's documents were pulled. */
  partial: boolean;
  columns: SheetColumn[];
  /** The CSV's rows in order, then pulled documents missing from the CSV (status "deleted"). */
  rows: SheetRow[];
  /** Each pulled document's cells as they were pulled, aligned with `columns`. */
  pulled: Record<string, string[]>;
  /** Hash of the CSV file, to spot changes made by other programs. */
  hash: string;
  /** Cells a merging pull marked as conflicts, with both values as cell text ("" = missing). */
  conflicts: SheetConflict[];
}

export interface SheetFile {
  /** The collection's path, as rows' paths start with it. */
  name: string;
  /** Its CSV, relative to the workspace root. */
  file: string;
}

export interface SheetConflict { id: string; field: string; local: string; remote: string }

/** The sheet as the editor has it: only the rows that stay in the CSV, in order. */
export interface SheetEdit {
  columns: Pick<SheetColumn, 'field' | 'type' | 'bare'>[];
  rows: { id: string; cells: string[] }[];
}

export interface SaveRequest extends SheetEdit {
  /** The hash the editor loaded; the save is refused if the file changed since. */
  hash: string;
}

/**
 * A sheet sent as its changes from the one the editor loaded, so a big sheet isn't resent whole
 * on every edit. The server answers 409 with `stale: true` if it no longer has that sheet.
 */
export interface SheetPatch {
  /** The `hash` of the loaded sheet. */
  base: string;
  columns: SheetEdit['columns'];
  /** Each column's index among the loaded sheet's columns, or -1 for a new one (its cells are ""). */
  from: number[];
  /**
   * The rows, in order: [start, count] for a run of the loaded sheet's rows (rows in the CSV, by
   * index) whose id and cells are unchanged, or a row given in full.
   */
  rows: ([number, number] | { id: string; cells: string[] })[];
}

export interface SavePatch extends SheetPatch {
  /** The hash of the file when the editor last loaded or saved it. */
  hash: string;
}

export interface Problem {
  /** Index into SheetEdit.rows, when the problem is in one row. */
  row?: number;
  /** Index into SheetEdit.columns, when it is in one cell. */
  col?: number;
  message: string;
}

export interface SaveResult {
  hash: string;
  /** The CSVs that were written (only ones whose text changed), relative to the workspace root. */
  files: string[];
}

/** What `firerow push` would do with the sheet: the same counts `firerow status` shows. */
export interface PlanSummary {
  creates: number;
  updates: number;
  deletes: number;
  /** Columns removed from the sheet; push leaves those fields in Firestore unless asked. */
  droppedColumns: string[];
  renames: { from: string; to: string }[];
}

export interface CheckResult {
  problems: Problem[];
  /** Missing when there are problems: push would refuse the sheet. */
  plan?: PlanSummary;
}
