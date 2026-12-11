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
  collection: string;
  /** The CSV, relative to the workspace root. */
  file: string;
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

export interface Problem {
  /** Index into SheetEdit.rows, when the problem is in one row. */
  row?: number;
  /** Index into SheetEdit.columns, when it is in one cell. */
  col?: number;
  message: string;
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
