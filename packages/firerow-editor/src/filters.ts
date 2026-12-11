// Column filters: which conditions each column type offers, and whether a cell matches one.
// Cells are CSV text: "" is a missing field, '""' an empty string, "null" is null (except in
// plain text columns, where it's the word null).
import type { Col } from './model';

export type StateOp = 'missing' | 'null' | 'empty' | 'present';
export type ValueOp = 'eq' | 'ne' | 'contains' | 'starts' | 'gt' | 'gte' | 'lt' | 'lte' | 'true' | 'false';
export type FilterOp = StateOp | ValueOp;

export interface Filter { field: string; op: FilterOp; value: string }

const LABEL: Record<FilterOp, string> = {
  missing: 'is missing', null: 'is null', empty: 'is empty text', present: 'has a value',
  eq: '=', ne: '≠', contains: 'contains', starts: 'starts with', gt: '>', gte: '≥', lt: '<', lte: '≤',
  true: 'is true', false: 'is false',
};
const DATE_LABEL: Partial<Record<FilterOp, string>> = { gt: 'after', gte: 'on or after', lt: 'before', lte: 'on or before' };

export function opLabel(c: Col, op: FilterOp): string {
  return (c.type === 'timestamp' && DATE_LABEL[op]) || LABEL[op];
}

const isText = (c: Col) => c.type === 'string' || c.guessed;
const isNullable = (c: Col) => c.type !== 'string' || c.guessed;

/** Conditions on whether there's a value at all; they work on every column. */
export function stateOps(c: Col): StateOp[] {
  return [
    'missing',
    ...(isNullable(c) ? ['null' as const] : []),
    ...(isText(c) ? ['empty' as const] : []),
    'present',
  ];
}

/** Conditions on the value itself, by column type. */
export function valueOps(c: Col): ValueOp[] {
  if (c.guessed) return ['eq', 'ne', 'contains', 'starts', 'gt', 'lt'];
  switch (c.type) {
    case 'string': case 'reference': return ['eq', 'ne', 'contains', 'starts'];
    case 'number': return ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'];
    case 'timestamp': return ['gt', 'gte', 'lt', 'lte'];
    case 'boolean': return ['true', 'false'];
    case 'null': return [];
    default: return ['contains']; // arrays, maps, mixed, geopoints, bytes: search their text
  }
}

/** The operation takes a typed value. */
export const needsValue = (op: FilterOp) => !['missing', 'null', 'empty', 'present', 'true', 'false'].includes(op);

/** Why the typed value can't be used for this filter, if it can't. */
export function filterError(c: Col, op: FilterOp, value: string): string | undefined {
  if (!needsValue(op)) return undefined;
  if (value === '') return 'Type a value to compare with.';
  if (c.type === 'number' && !c.guessed && Number.isNaN(Number(value.trim()))) return `"${value}" is not a number.`;
  if (c.type === 'timestamp' && Number.isNaN(Date.parse(value.trim()))) return `"${value}" is not a date. Try 2024-05-01 or 2024-05-01T09:30:00Z.`;
  return undefined;
}

/** What a cell holds, for comparing: undefined for missing and null (they never match a comparison). */
function cellValue(c: Col, text: string): string | undefined {
  if (text === '') return undefined;
  if (isNullable(c) && text.trim() === 'null') return undefined;
  if (isText(c) && text === '""') return '';
  return text;
}

const asNumber = (t: string) => (t.trim() === '' ? NaN : Number(t.trim()));

/** Order of a cell and a filter value; NaN when they can't be compared (that never matches). */
function compare(c: Col, a: string, b: string): number {
  if (c.type === 'timestamp') return Date.parse(a.trim()) - Date.parse(b.trim());
  // A cell that isn't a valid number (one waiting to be fixed) matches no number comparison.
  if (c.type === 'number') return asNumber(a) - asNumber(b);
  if (c.guessed) {
    const x = asNumber(a), y = asNumber(b);
    if (!Number.isNaN(x) && !Number.isNaN(y)) return x - y;
    if (!Number.isNaN(x) || !Number.isNaN(y)) return NaN; // a number against text
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

export function matches(c: Col, text: string, f: Filter): boolean {
  switch (f.op) {
    case 'missing': return text === '';
    case 'null': return isNullable(c) && text.trim() === 'null';
    case 'empty': return isText(c) && text === '""';
    case 'present': return cellValue(c, text) !== undefined;
  }
  const v = cellValue(c, text);
  if (v === undefined) return false;
  switch (f.op) {
    case 'true': return v.trim().toLowerCase() === 'true';
    case 'false': return v.trim().toLowerCase() === 'false';
    case 'contains': return v.toLowerCase().includes(f.value.toLowerCase());
    case 'starts': return v.toLowerCase().startsWith(f.value.toLowerCase());
  }
  const d = compare(c, v, f.value);
  if (Number.isNaN(d)) return false;
  switch (f.op) {
    case 'eq': return d === 0;
    case 'ne': return d !== 0;
    case 'gt': return d > 0;
    case 'gte': return d >= 0;
    case 'lt': return d < 0;
    case 'lte': return d <= 0;
  }
  return false;
}

/** "salary > 50000", for chips. */
export function describe(c: Col, f: Filter): string {
  return needsValue(f.op) ? `${c.field} ${opLabel(c, f.op)} ${f.value}` : `${c.field} ${opLabel(c, f.op)}`;
}

// ---------- sorting ----------

export interface Sort { field: string; dir: 'asc' | 'desc' }

/**
 * Order two cells of a column for sorting. Values come first, in order; then, whatever the direction,
 * values that can't be compared with them (text in a number column, waiting to be fixed), null, and
 * missing fields.
 */
export function sortCompare(c: Col, a: string, b: string, dir: Sort['dir']): number {
  const rank = (t: string) => (t === '' ? 2 : cellValue(c, t) === undefined ? 1 : 0);
  const ra = rank(a), rb = rank(b);
  if (ra !== rb || ra > 0) return ra - rb;
  const x = cellValue(c, a)!, y = cellValue(c, b)!;
  let d = compare(c, x, y);
  if (Number.isNaN(d)) {
    // One side isn't a number (or a date): numbers first, then the rest as text.
    const nx = Number.isNaN(c.type === 'timestamp' ? Date.parse(x) : asNumber(x));
    const ny = Number.isNaN(c.type === 'timestamp' ? Date.parse(y) : asNumber(y));
    // Values that aren't numbers (or dates) go after the rest in either direction, like null and missing.
    if (nx !== ny) return nx ? 1 : -1;
    d = x < y ? -1 : x > y ? 1 : 0;
  }
  return dir === 'asc' ? d : -d;
}
