// The editor page: a spreadsheet-like grid over one pulled collection.
import { api, ApiError, Offline } from './api.js';
import { fieldNameError, isChanged, Model, Problems, type Col, type Row } from './model.js';
import type { FieldType, PlanSummary, Sheet } from './protocol.js';

const ROW_H = 34;
const OVERSCAN = 8;
const GUTTER_W = 40;
const ID_W = 170;
const ADD_W = 44;
const WIDTH: Record<FieldType, number> = {
  string: 190, number: 120, boolean: 110, null: 90, timestamp: 230, geopoint: 170,
  reference: 230, bytes: 160, array: 220, map: 240, any: 200,
};
const ID = -1; // the _id column
/** Room for the name, the NEW tag and the type in the header. */
const colWidth = (c: Col) => Math.max(WIDTH[c.type], Math.min(320, c.field.length * 8 + (c.isNew ? 44 : 0) + 80));

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// ---------- state ----------

const model = new Model();
let sheet: Sheet | undefined;
let hash = '';
let problems = new Problems();
let plan: PlanSummary | undefined;
let checking = false;

const ui = {
  sel: undefined as { key: number; col: number } | undefined,
  editing: undefined as { key: number; col: number; start: string } | undefined,
  q: '',
  onlyChanged: false,
  hidden: new Set<string>(),
  changesOpen: true,
  offline: false,
  /** The selection came from the user (not the default one), so clicking it again edits. */
  armed: false,
  /** The CSV was changed by another program while there were unsaved edits. */
  outside: false,
};

/** Rows shown, after search and "changed only". Recomputed when the data or filters change. */
let shown: Row[] = [];
let shownFor = '';

function rowChanged(r: Row): boolean {
  return r.status !== 'kept' || r.cells.some((_, j) => isChanged(r, j)) || problems.byRow.has(r.key);
}

function visibleCols(): number[] {
  return model.cols.flatMap((c, j) => (ui.hidden.has(c.field) ? [] : [j]));
}

function refreshShown(): void {
  const key = `${model.version}|${ui.q}|${ui.onlyChanged}|${problems.count}`;
  if (key === shownFor) return;
  shownFor = key;
  const q = ui.q.trim().toLowerCase();
  shown = model.rows.filter((r) => (!ui.onlyChanged || rowChanged(r))
    && (!q || r.id.toLowerCase().includes(q) || r.cells.some((c) => c.toLowerCase().includes(q))));
}

// ---------- cell display ----------

const isNullable = (c: Col) => c.type !== 'string' || c.guessed;
const isJson = (c: Col) => c.type === 'array' || c.type === 'map' || c.type === 'any';

function typeLabel(c: Col): string {
  return c.guessed ? 'auto' : c.type === 'any' ? 'mixed' : c.type;
}

function renderValue(td: HTMLElement, c: Col, text: string): void {
  if (text === '') { td.append(el('span', 'chip faint', 'missing')); return; }
  if (text === '""' && (c.type === 'string' || c.guessed)) { td.append(el('span', 'chip', '""')); return; }
  if (text.trim() === 'null' && isNullable(c)) { td.append(el('span', 'chip', 'null')); return; }
  if (c.type === 'boolean') {
    const on = text.trim().toLowerCase() === 'true';
    const b = el('span', 'bool' + (on ? ' on' : ''));
    b.append(el('span', 'box', on ? '✓' : ''), el('span', '', text.trim()));
    td.append(b);
    return;
  }
  const span = el('span', 'val' + (c.type === 'number' ? ' num' : '') + (c.type !== 'string' ? ' mono' : ''), text);
  td.append(span);
}

// ---------- grid ----------

const ICONS = {
  trash: 'M3 4h10M6.5 4V2.5h3V4M4.5 4l.6 9.5h5.8l.6-9.5',
  restore: 'M3.5 8a4.5 4.5 0 1 0 1.3-3.2M3.5 2.5v2.8h2.8',
};
function icon(name: keyof typeof ICONS): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.4');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

const grid = $('grid');
const tb = $('tb');
/**
 * Keyboard focus sits in this hidden text box while a cell is selected. Typing into it, IME
 * composition included (Vietnamese Telex, Chinese, Japanese…), starts editing with what was typed.
 */
const sink = $<HTMLTextAreaElement>('sink');
const focusGrid = () => sink.focus({ preventScroll: true });
sink.addEventListener('input', (e) => {
  if ((e as InputEvent).isComposing) return;
  takeTyped();
});
sink.addEventListener('compositionend', () => takeTyped());
function takeTyped(): void {
  const typed = sink.value;
  sink.value = '';
  if (typed && !ui.editing) startEdit(typed);
}

function renderHead(): void {
  const cols = visibleCols();
  const cg = $('cg');
  cg.replaceChildren(el('col'), el('col'), ...cols.map(() => el('col')), el('col'));
  const widths = [GUTTER_W, ID_W, ...cols.map((j) => colWidth(model.cols[j])), ADD_W];
  [...cg.children].forEach((c, i) => ((c as HTMLElement).style.width = widths[i] + 'px'));
  $('t').style.width = widths.reduce((a, b) => a + b, 0) + 'px';

  const tr = el('tr');
  const g = el('th', 'gutter'); g.setAttribute('aria-label', 'Actions');
  const idh = el('th', 'idcol');
  idh.append(el('span', 'name', '_id'), el('span', 'type', 'id'));
  tr.append(g, idh);
  for (const j of cols) {
    const c = model.cols[j];
    const th = el('th');
    th.scope = 'col';
    th.title = `${c.field} · ${c.guessed ? 'each value\'s type is guessed' : c.type}`;
    const name = el('span', 'name', c.field);
    th.append(name);
    if (c.isNew) th.append(el('span', 'tag new', 'new'));
    th.append(el('span', 'type', typeLabel(c)));
    tr.append(th);
  }
  const add = el('th', 'addcol');
  const btn = el('button', 'btn icon', '+');
  btn.type = 'button'; btn.id = 'add-field'; btn.title = 'Add a field'; btn.setAttribute('aria-label', 'Add a field');
  btn.addEventListener('click', () => openAddField(btn));
  add.append(btn);
  tr.append(add);
  $('th').replaceChildren(tr);
}

function renderBody(): void {
  refreshShown();
  const cols = visibleCols();
  const top = grid.scrollTop;
  const height = grid.clientHeight || 600;
  const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
  const last = Math.min(shown.length, Math.ceil((top + height) / ROW_H) + OVERSCAN);
  const frag = document.createDocumentFragment();

  const spacer = (h: number) => { const tr = el('tr', 'spacer'); tr.style.height = h + 'px'; tr.append(el('td')); return tr; };
  if (first > 0) frag.append(spacer(first * ROW_H));

  for (let i = first; i < last; i++) {
    const r = shown[i];
    const tr = el('tr', r.status);
    tr.dataset.key = String(r.key);
    tr.setAttribute('aria-rowindex', String(i + 2));

    const g = el('td', 'gutter');
    const act = el('button', 'btn icon small row-act');
    act.append(icon(r.status === 'deleted' ? 'restore' : 'trash'));
    act.type = 'button';
    act.dataset.act = r.status === 'deleted' ? 'restore' : 'delete';
    act.title = r.status === 'deleted' ? 'Restore this document' : r.status === 'new' ? 'Remove this new document' : 'Delete this document';
    act.setAttribute('aria-label', act.title + (r.id ? ` (${r.id})` : ''));
    g.append(act);
    tr.append(g);

    const rowProblems = problems.row(r.key);
    const idTd = el('td', 'idcol cell');
    idTd.dataset.col = String(ID);
    if (r.status === 'new') idTd.classList.add('editable');
    if (rowProblems.length) { idTd.classList.add('error'); idTd.title = rowProblems.join('\n'); }
    if (isEditing(r.key, ID)) idTd.append(editor());
    else {
      idTd.append(el('span', 'mono ' + (r.id ? '' : 'faint italic'), r.id || (r.status === 'new' ? 'auto id' : '')));
      if (r.status !== 'kept') idTd.append(el('span', 'tag ' + r.status, r.status));
    }
    markSel(idTd, r.key, ID);
    tr.append(idTd);

    for (const j of cols) {
      const c = model.cols[j];
      const td = el('td', 'cell');
      td.dataset.col = String(j);
      if (isChanged(r, j)) td.classList.add('changed');
      const err = problems.cell(r.key, j);
      if (err) { td.classList.add('error'); td.title = err; }
      if (isEditing(r.key, j) && !isJson(c)) td.append(editor());
      else renderValue(td, c, r.cells[j]);
      markSel(td, r.key, j);
      tr.append(td);
    }
    tr.append(el('td', 'addcol'));
    frag.append(tr);
  }
  if (last < shown.length) frag.append(spacer((shown.length - last) * ROW_H));
  tb.replaceChildren(frag);

  const empty = $('empty');
  empty.hidden = shown.length > 0;
  empty.textContent = model.rows.length === 0 ? 'No documents yet. Add one with "New document".'
    : ui.onlyChanged ? 'No changed rows.' : 'No rows match the search.';
  $('rowcount').textContent = shown.length === model.rows.length
    ? `${model.rows.length.toLocaleString()} rows` : `${shown.length.toLocaleString()} of ${model.rows.length.toLocaleString()} rows`;
  positionPop();
}

function markSel(td: HTMLElement, key: number, col: number): void {
  if (ui.sel?.key === key && ui.sel.col === col) { td.classList.add('sel'); td.setAttribute('aria-selected', 'true'); }
}

const isEditing = (key: number, col: number) => ui.editing?.key === key && ui.editing.col === col;

let scrollQueued = false;
grid.addEventListener('scroll', () => {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => { scrollQueued = false; renderBody(); });
});
new ResizeObserver(() => renderBody()).observe(grid);

// ---------- selection and keyboard ----------

function select(key: number, col: number, scroll = true): void {
  if (ui.editing && (ui.editing.key !== key || ui.editing.col !== col)) commitEdit(false);
  ui.sel = { key, col };
  ui.armed = true;
  renderBody();
  if (scroll) scrollToSel();
  if (!ui.editing) focusGrid();
}

function scrollToSel(): void {
  if (!ui.sel) return;
  const i = shown.findIndex((r) => r.key === ui.sel!.key);
  if (i < 0) return;
  const head = ($('th').firstElementChild as HTMLElement | null)?.offsetHeight ?? 0;
  const y = i * ROW_H;
  if (y < grid.scrollTop) grid.scrollTop = y;
  else if (y + ROW_H > grid.scrollTop + grid.clientHeight - head) grid.scrollTop = y + ROW_H - grid.clientHeight + head;
  if (ui.sel.col !== ID) {
    const cols = visibleCols();
    const k = cols.indexOf(ui.sel.col);
    let x = GUTTER_W + ID_W;
    for (let n = 0; n < k; n++) x += colWidth(model.cols[cols[n]]);
    const w = colWidth(model.cols[ui.sel.col]);
    const frozen = GUTTER_W + ID_W;
    if (x - frozen < grid.scrollLeft) grid.scrollLeft = x - frozen;
    else if (x + w > grid.scrollLeft + grid.clientWidth - ADD_W) grid.scrollLeft = x + w - grid.clientWidth + ADD_W;
  }
  renderBody();
}

function move(dRow: number, dCol: number): void {
  if (!ui.sel || !shown.length) {
    if (shown.length) select(shown[0].key, visibleCols()[0] ?? ID);
    return;
  }
  const cols = [ID, ...visibleCols()];
  let i = shown.findIndex((r) => r.key === ui.sel!.key);
  let k = cols.indexOf(ui.sel.col);
  if (i < 0) i = 0;
  if (k < 0) k = 0;
  k += dCol;
  if (k >= cols.length) { k = 0; i++; } else if (k < 0) { k = cols.length - 1; i--; }
  i = Math.max(0, Math.min(shown.length - 1, i + dRow));
  select(shown[i].key, cols[k]);
}

function canEdit(r: Row, col: number): boolean {
  if (r.status === 'deleted') return false;
  return col === ID ? r.status === 'new' : true;
}

sink.addEventListener('keydown', (e) => {
  if (ui.editing || e.isComposing) return;
  const mod = e.ctrlKey || e.metaKey;
  const r = ui.sel && model.row(ui.sel.key);
  switch (e.key) {
    case 'ArrowDown': e.preventDefault(); return move(1, 0);
    case 'ArrowUp': e.preventDefault(); return move(-1, 0);
    case 'ArrowRight': e.preventDefault(); return move(0, 1);
    case 'ArrowLeft': e.preventDefault(); return move(0, -1);
    case 'Tab': e.preventDefault(); return move(0, e.shiftKey ? -1 : 1);
    case 'Home': e.preventDefault(); return move(0, -999);
    case 'PageDown': e.preventDefault(); return move(Math.floor(grid.clientHeight / ROW_H) - 1, 0);
    case 'PageUp': e.preventDefault(); return move(-Math.floor(grid.clientHeight / ROW_H) + 1, 0);
  }
  if (!r || !ui.sel) return;
  const col = ui.sel.col;
  if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); return startEdit(); }
  if ((e.key === 'Delete' || e.key === 'Backspace') && !mod) {
    e.preventDefault();
    if (!canEdit(r, col)) return;
    if (col === ID) model.setId(r.key, ''); else model.setCell(r.key, col, '');
    return changed();
  }
  if (e.key === ' ' && col !== ID && model.cols[col].type === 'boolean' && canEdit(r, col)) {
    e.preventDefault();
    model.setCell(r.key, col, r.cells[col].trim().toLowerCase() === 'true' ? 'false' : 'true');
    return changed();
  }
  // Other typing reaches the sink's input event, which starts editing.
});

tb.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const tr = target.closest('tr');
  if (!tr?.dataset.key) return;
  const key = Number(tr.dataset.key);
  const act = target.closest<HTMLElement>('[data-act]')?.dataset.act;
  if (act === 'delete') { model.deleteRow(key); return changed(); }
  if (act === 'restore') { model.restoreRow(key); return changed(); }
  const td = target.closest<HTMLElement>('td[data-col]');
  if (!td || target.closest('.editor')) return;
  const col = Number(td.dataset.col);
  if (ui.armed && ui.sel?.key === key && ui.sel.col === col && !ui.editing) return startEdit();
  select(key, col, false);
});
tb.addEventListener('dblclick', (e) => {
  const td = (e.target as HTMLElement).closest<HTMLElement>('td[data-col]');
  if (td && !ui.editing) startEdit();
});

// ---------- editing ----------

let ed: HTMLInputElement | HTMLTextAreaElement | undefined;

function editor(): HTMLElement {
  const wrap = el('div', 'editor');
  if (ed && !(ed instanceof HTMLTextAreaElement)) wrap.append(ed);
  return wrap;
}

function startEdit(typed?: string): void {
  if (!ui.sel) return;
  const r = model.row(ui.sel.key);
  if (!r || !canEdit(r, ui.sel.col)) {
    if (r?.status === 'deleted') toast('Restore the document first to edit it.');
    else if (r && ui.sel.col === ID) toast('Ids of documents already in Firestore can\'t be changed.');
    return;
  }
  const col = ui.sel.col;
  const text = col === ID ? r.id : r.cells[col];
  ui.editing = { key: r.key, col, start: text };
  const json = col !== ID && isJson(model.cols[col]);
  ed = json ? el('textarea', 'json mono') : el('input', col === ID || model.cols[col].type !== 'string' ? 'mono' : '');
  ed.value = typed ?? text;
  ed.setAttribute('aria-label', col === ID ? 'Document id' : `${model.cols[col].field} (${typeLabel(model.cols[col])})`);
  if (col === ID) ed.placeholder = 'auto id';
  ed.spellcheck = false;
  ed.addEventListener('keydown', onEditKey);
  ed.addEventListener('blur', () => setTimeout(() => {
    // Leaving for the panel's own buttons keeps editing; anywhere else commits.
    if (ui.editing && !$('pop').contains(document.activeElement) && document.activeElement !== ed) commitEdit(false);
  }, 0));
  renderBody();
  renderPop();
  ed.focus();
  const end = ed.value.length;
  ed.setSelectionRange(end, end);
}

function onEditKey(e: Event): void {
  const k = e as KeyboardEvent;
  const textarea = ed instanceof HTMLTextAreaElement;
  if (k.key === 'Escape') { k.preventDefault(); cancelEdit(); }
  else if (k.key === 'Enter' && (!textarea || k.ctrlKey || k.metaKey)) { k.preventDefault(); commitEdit(); move(1, 0); }
  else if (k.key === 'Tab') { k.preventDefault(); commitEdit(); move(0, k.shiftKey ? -1 : 1); }
}

/** Write the editor's text into the sheet. */
function commitEdit(refocus = true, text = ed?.value): void {
  const e = ui.editing;
  if (!e) return;
  ui.editing = undefined;
  ed = undefined;
  if (text !== undefined) {
    if (e.col === ID) model.setId(e.key, text.trim());
    else model.setCell(e.key, e.col, text);
  }
  $('pop').hidden = true;
  changed();
  if (refocus) focusGrid();
}

function cancelEdit(): void {
  if (!ui.editing) return;
  ui.editing = undefined;
  ed = undefined;
  $('pop').hidden = true;
  renderBody();
  focusGrid();
}

/** The panel under the cell being edited: what the field is, shortcuts for special values, errors. */
function renderPop(): void {
  const pop = $('pop');
  const e = ui.editing;
  if (!e) { pop.hidden = true; return; }
  const r = model.row(e.key)!;
  pop.replaceChildren();
  pop.hidden = false;

  const head = el('div', 'pop-head');
  if (e.col === ID) {
    head.append(el('span', 'mono', '_id · document id'));
    pop.setAttribute('aria-label', 'Document id');
  } else {
    const c = model.cols[e.col];
    head.append(el('span', 'mono', `${c.field} · ${typeLabel(c)}`));
    pop.setAttribute('aria-label', c.field);
    const rm = button('Remove field', 'btn danger small', () => commitEdit(true, ''));
    rm.title = 'This document will have no such field (Delete key)';
    head.append(rm);
  }
  pop.append(head);

  if (ed instanceof HTMLTextAreaElement) pop.append(ed);

  const err = e.col === ID ? problems.row(r.key).join(' ') : problems.cell(r.key, e.col);
  if (err) pop.append(el('p', 'pop-err', err));

  if (e.col === ID) {
    pop.append(el('p', 'muted small', 'Leave it blank and Firestore picks an id when you push. Ids can\'t contain "/".'));
  } else {
    const c = model.cols[e.col];
    if (e.start === '' ) pop.append(el('p', 'muted small', `This document has no ${c.field} field. Push leaves it that way unless you set a value.`));
    const pills = el('div', 'pills');
    pills.append(el('span', 'muted small', 'Set to'));
    if (c.type === 'boolean') {
      pills.append(button('true', 'pill', () => commitEdit(true, 'true')), button('false', 'pill', () => commitEdit(true, 'false')));
    }
    if (c.type === 'string' || c.guessed) pills.append(button('"" empty text', 'pill', () => commitEdit(true, '""')));
    if (isNullable(c)) pills.append(button('null', 'pill', () => commitEdit(true, 'null')));
    pop.append(pills);
    if (r.status === 'kept' && r.pulled && r.pulled[e.col] !== e.start) {
      const was = el('div', 'was small');
      was.append(el('span', 'muted', 'Pulled: '), el('span', 'mono', r.pulled[e.col] === '' ? 'missing' : r.pulled[e.col]));
      const pulledText = r.pulled[e.col];
      was.append(button('Revert', 'link', () => commitEdit(true, pulledText)));
      pop.append(was);
    }
    pop.append(el('p', 'muted small', hint(c)));
  }
  pop.append(el('p', 'muted small keys', ed instanceof HTMLTextAreaElement ? 'Ctrl+Enter keeps · Esc undoes' : 'Enter keeps · Tab next · Esc undoes'));
  positionPop();
}

function hint(c: Col): string {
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

function button(text: string, cls: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', cls, text);
  b.type = 'button';
  b.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus in the editor
  b.addEventListener('click', onClick);
  return b;
}

function positionPop(): void {
  const pop = $('pop');
  if (pop.hidden || !ui.editing) return;
  const td = tb.querySelector<HTMLElement>(`tr[data-key="${ui.editing.key}"] td[data-col="${ui.editing.col}"]`);
  if (!td) { pop.style.visibility = 'hidden'; return; }
  pop.style.visibility = '';
  const cell = td.getBoundingClientRect();
  const box = grid.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  let left = Math.min(cell.left, window.innerWidth - w - 8);
  let top = cell.bottom + 4;
  if (top + h > window.innerHeight - 8) top = Math.max(8, cell.top - h - 4);
  left = Math.max(8, left);
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
  // Out of the grid's view: hide rather than float over other sections.
  pop.style.visibility = cell.bottom < box.top || cell.top > box.bottom ? 'hidden' : '';
}
window.addEventListener('resize', positionPop);

// ---------- copy and paste ----------

grid.addEventListener('copy', (e) => {
  if (ui.editing || !ui.sel) return;
  const r = model.row(ui.sel.key);
  if (!r) return;
  e.preventDefault();
  e.clipboardData?.setData('text/plain', ui.sel.col === ID ? r.id : r.cells[ui.sel.col]);
});

grid.addEventListener('paste', (e) => {
  if (ui.editing || !ui.sel) return;
  const text = e.clipboardData?.getData('text/plain');
  if (text === undefined) return;
  e.preventDefault();
  const block = parseTsv(text);
  const cols = [ID, ...visibleCols()];
  const i0 = shown.findIndex((r) => r.key === ui.sel!.key);
  const k0 = cols.indexOf(ui.sel.col);
  let skipped = 0, set = 0;
  block.forEach((line, di) => {
    const r = shown[i0 + di];
    if (!r) { skipped += line.length; return; }
    line.forEach((v, dk) => {
      const col = cols[k0 + dk];
      if (col === undefined || !canEdit(r, col)) { skipped++; return; }
      if (col === ID) model.setId(r.key, v.trim()); else model.setCell(r.key, col, v);
      set++;
    });
  });
  changed();
  if (skipped) toast(`Pasted ${set} cell${set === 1 ? '' : 's'}; ${skipped} didn't fit (past the last row or column, deleted rows, or existing ids).`);
});

/** Tab-separated text as spreadsheets copy it, with "quoted" cells holding tabs or line breaks. */
export function parseTsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', i = 0, quoted = false;
  text = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 2; continue; }
      if (ch === '"') { quoted = false; i++; continue; }
      cell += ch; i++; continue;
    }
    if (ch === '"' && cell === '') { quoted = true; i++; continue; }
    if (ch === '\t') { row.push(cell); cell = ''; i++; continue; }
    if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++; continue; }
    cell += ch; i++;
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

// ---------- adding things ----------

$('add-doc').addEventListener('click', () => {
  if (ui.editing) commitEdit(false);
  ui.q = ''; ($('q') as HTMLInputElement).value = '';
  const r = model.addRow();
  changed();
  select(r.key, ID);
  startEdit();
});

function openAddField(anchor: HTMLElement): void {
  if (ui.editing) commitEdit(false);
  const box = $('addfield');
  const types: (FieldType | 'auto')[] = ['string', 'number', 'boolean', 'timestamp', 'geopoint', 'reference', 'array', 'map', 'auto'];
  const label = (t: string) => (t === 'auto' ? 'auto (guess each value)' : t);
  box.replaceChildren();
  box.append(el('h3', '', 'Add a field'));

  const name = el('input', 'mono');
  name.placeholder = 'fieldName';
  name.setAttribute('aria-label', 'Field name');
  const type = el('select');
  type.setAttribute('aria-label', 'Type');
  for (const t of types) { const o = el('option', '', label(t)); o.value = t; type.append(o); }

  const modes = [['missing', 'No field'], ['null', 'null'], ['value', 'A value']] as const;
  let mode: string = 'missing';
  const modeRow = el('div', 'pills');
  const modeBtns = modes.map(([m, text]) => {
    const b = button(text, 'pill', () => { mode = m; sync(); if (m === 'value') value.focus(); });
    modeRow.append(b);
    return [m, b] as const;
  });
  const value = el('input', 'mono');
  value.setAttribute('aria-label', 'Value for existing documents');
  const err = el('p', 'pop-err');
  const note = el('p', 'muted small');

  const field = (labelText: string, input: HTMLElement) => { const l = el('label', 'field'); l.append(el('span', 'small muted', labelText), input); return l; };
  box.append(field('Name', name), field('Type', type), el('span', 'small muted', 'Existing documents get'), modeRow, value, err, note);

  const actions = el('div', 'actions');
  const cancel = button('Cancel', 'btn', close);
  const ok = button('Add field', 'btn primary', submit);
  actions.append(cancel, ok);
  box.append(actions);

  function sync(): void {
    for (const [m, b] of modeBtns) b.classList.toggle('on', m === mode);
    value.hidden = mode !== 'value';
    const t = type.value;
    value.placeholder = t === 'boolean' ? 'true or false' : t === 'array' ? '[]' : t === 'map' ? '{}' : t === 'number' ? '0' : 'value';
    (modeBtns[1][1] as HTMLButtonElement).hidden = t === 'string';
    if (t === 'string' && mode === 'null') mode = 'missing';
    note.textContent = mode === 'missing'
      ? 'Push won\'t touch existing documents; only the ones you fill in get the field.'
      : `Push writes it to all ${model.rows.filter((r) => r.status !== 'deleted').length} documents in this sheet.`;
    err.textContent = '';
  }
  function submit(): void {
    const problem = fieldNameError(name.value, model.cols);
    if (problem) { err.textContent = problem; name.focus(); return; }
    if (mode === 'value' && value.value === '') { err.textContent = 'Type the value, or pick "No field".'; value.focus(); return; }
    const fill = mode === 'missing' ? '' : mode === 'null' ? 'null' : value.value;
    model.addColumn(name.value, type.value as FieldType | 'auto', fill);
    close();
    renderHead();
    changed();
    const col = model.cols.length - 1;
    if (shown.length) select(shown[0].key, col);
    toast(`Added ${name.value}.`);
  }
  function close(): void { box.hidden = true; document.removeEventListener('mousedown', outside, true); anchor.focus(); }
  function outside(e: MouseEvent): void { if (!box.contains(e.target as Node) && e.target !== anchor) close(); }

  type.addEventListener('change', sync);
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (e.key === 'Enter' && e.target instanceof HTMLInputElement) { e.preventDefault(); submit(); }
  });
  box.hidden = false;
  const a = anchor.getBoundingClientRect();
  box.style.left = Math.max(8, Math.min(a.right - box.offsetWidth, window.innerWidth - box.offsetWidth - 8)) + 'px';
  box.style.top = Math.min(a.bottom + 4, window.innerHeight - box.offsetHeight - 8) + 'px';
  sync();
  name.focus();
  document.addEventListener('mousedown', outside, true);
}

// ---------- toolbar ----------

$('q').addEventListener('input', (e) => { ui.q = (e.target as HTMLInputElement).value; grid.scrollTop = 0; renderBody(); });

$('only-changed').addEventListener('click', () => {
  ui.onlyChanged = !ui.onlyChanged;
  $('only-changed').setAttribute('aria-checked', String(ui.onlyChanged));
  grid.scrollTop = 0;
  renderBody();
});

$('cols-btn').addEventListener('click', () => {
  const menu = $('cols-menu');
  menu.hidden = !menu.hidden;
  $('cols-btn').setAttribute('aria-expanded', String(!menu.hidden));
  if (!menu.hidden) renderColsMenu();
});
document.addEventListener('mousedown', (e) => {
  const menu = $('cols-menu');
  if (!menu.hidden && !(e.target as HTMLElement).closest('.menu-wrap')) { menu.hidden = true; $('cols-btn').setAttribute('aria-expanded', 'false'); }
});

function renderColsMenu(): void {
  const menu = $('cols-menu');
  menu.replaceChildren();
  const top = el('div', 'menu-head');
  top.append(el('span', 'small muted', 'Show columns'), button('Show all', 'link', () => { ui.hidden.clear(); renderColsMenu(); renderGrid(); }));
  const list = el('div', 'menu-list');
  model.cols.forEach((c) => {
    const l = el('label', 'check');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = !ui.hidden.has(c.field);
    box.addEventListener('change', () => { if (box.checked) ui.hidden.delete(c.field); else ui.hidden.add(c.field); renderGrid(); });
    l.append(box, el('span', 'mono', c.field), el('span', 'muted small', typeLabel(c)));
    list.append(l);
  });
  menu.append(top, list, el('p', 'muted small', 'Hiding a column only hides it here: the CSV and push keep it.'));
}

$('undo').addEventListener('click', () => doUndo(false));
$('redo').addEventListener('click', () => doUndo(true));

function doUndo(redo: boolean): void {
  if (ui.editing) cancelEdit();
  const done = redo ? model.redo() : model.undo();
  if (!done) return;
  renderHead();
  changed();
}

document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return;
  const k = e.key.toLowerCase();
  if (k === 's') { e.preventDefault(); if (ui.editing) commitEdit(false); void save(); return; }
  // Inside a text box, the browser's own undo applies.
  const typing = (e.target as HTMLElement).matches('input, textarea, select');
  if (typing) return;
  if (k === 'z' && !e.shiftKey) { e.preventDefault(); doUndo(false); }
  else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); doUndo(true); }
});

// ---------- changes, checks and saving ----------

function renderGrid(): void { renderHead(); renderBody(); renderChrome(); }

function changed(): void {
  renderBody();
  renderChrome();
  scheduleCheck();
  notifyDirty();
}

let lastDirty = false;
function notifyDirty(): void {
  if (model.dirty === lastDirty) return;
  lastDirty = model.dirty;
  api.dirty(lastDirty).catch(() => undefined);
}

let checkTimer: number | undefined;
let checkSeq = 0;
function scheduleCheck(): void {
  clearTimeout(checkTimer);
  checking = true;
  checkTimer = window.setTimeout(runCheck, 250);
}

async function runCheck(): Promise<void> {
  const seq = ++checkSeq;
  const rows = model.savedRows();
  try {
    const result = await api.check(model.toEdit(rows));
    if (seq !== checkSeq) return;
    problems = new Problems(result.problems, rows.map((r) => r.key));
    plan = result.plan;
  } catch (e) {
    if (seq !== checkSeq) return;
    handleError(e);
  }
  checking = false;
  renderBody();
  renderChrome();
  if (ui.editing) renderPop();
}

function renderChrome(): void {
  $('undo').toggleAttribute('disabled', !model.canUndo);
  $('redo').toggleAttribute('disabled', !model.canRedo);
  const hiddenCount = model.cols.filter((c) => ui.hidden.has(c.field)).length;
  $('cols-count').textContent = hiddenCount ? `${model.cols.length - hiddenCount}/${model.cols.length}` : String(model.cols.length);

  const saved = $('saved');
  saved.textContent = ui.offline ? 'firerow stopped' : model.dirty ? 'Unsaved edits' : 'Saved';
  saved.className = 'saved ' + (ui.offline ? 'bad' : model.dirty ? 'dirty' : 'ok');
  ($('save') as HTMLButtonElement).disabled = !model.dirty || ui.offline;
  ($('discard') as HTMLButtonElement).disabled = !model.dirty || ui.offline;
  document.title = `${model.dirty ? '● ' : ''}${sheet?.collection ?? 'firerow'} · firerow`;

  const errs = $('problems');
  errs.hidden = problems.count === 0;
  errs.textContent = `${problems.count} to fix`;
  $('plan').textContent = checking ? 'Checking…'
    : problems.count ? 'Push will refuse this sheet until these are fixed. Saving still works.'
      : plan ? describePlan(plan) : '';

  renderChanges();
}

function describePlan(p: PlanSummary): string {
  const parts: string[] = [];
  if (p.creates) parts.push(`create ${p.creates}`);
  if (p.updates) parts.push(`update ${p.updates}`);
  if (p.deletes) parts.push(`delete ${p.deletes}`);
  let text = parts.length ? `Push would ${parts.join(', ')} document${p.creates + p.updates + p.deletes === 1 ? '' : 's'}.` : 'Nothing to push.';
  if (p.renames.length) text += ` Renamed: ${p.renames.map((r) => `${r.from} → ${r.to}`).join(', ')}.`;
  if (p.droppedColumns.length) text += ` Columns removed from the CSV (left in Firestore unless you push with --delete-fields): ${p.droppedColumns.join(', ')}.`;
  return text + ' Same as firerow status.';
}

const MAX_CHANGES = 300;
function renderChanges(): void {
  const list = $('change-list');
  list.hidden = !ui.changesOpen;
  $('changes-toggle').textContent = ui.changesOpen ? '▾' : '▸';
  $('changes-toggle').setAttribute('aria-expanded', String(ui.changesOpen));
  if (!ui.changesOpen) return;
  const items: HTMLElement[] = [];
  let total = 0;
  const add = (mark: string, who: string, field: string, text: string, go?: () => void) => {
    total++;
    if (items.length >= MAX_CHANGES) return;
    const li = el('li', 'mark-' + { '~': 'chg', '+': 'add', '-': 'del', '!': 'err' }[mark]);
    const b = el('button', 'change');
    b.type = 'button';
    b.append(el('span', 'mark', mark), el('span', 'mono who', who), el('span', 'mono field', field), el('span', 'what', text));
    if (go) b.addEventListener('click', go); else b.disabled = true;
    li.append(b);
    items.push(li);
  };
  for (const m of problems.general) add('!', '', '', m);
  model.cols.forEach((c, j) => { if (c.isNew) add('+', '', c.field, `new field (${typeLabel(c)})`, () => reveal(undefined, j)); });
  for (const r of model.rows) {
    const who = r.id || '(new)';
    for (const m of problems.row(r.key)) add('!', who, '', m, () => reveal(r, ID));
    if (r.status === 'new') add('+', who, '', r.id ? 'new document' : 'new document (auto id)', () => reveal(r, ID));
    else if (r.status === 'deleted') add('-', who, '', 'deleted', () => reveal(r, ID));
    r.cells.forEach((text, j) => {
      const err = problems.cell(r.key, j);
      if (err) add('!', who, model.cols[j].field, err, () => reveal(r, j));
      else if (isChanged(r, j)) add('~', who, model.cols[j].field, `${short(r.pulled![j])} → ${short(text)}`, () => reveal(r, j));
    });
  }
  if (total > items.length) items.push(el('li', 'muted small', `…and ${total - items.length} more. Use "Changed rows only" to see them in the grid.`));
  if (!total) items.push(el('li', 'muted small', 'No changes since the pull.'));
  list.replaceChildren(...items);
}

const short = (t: string) => (t === '' ? 'missing' : t.length > 40 ? t.slice(0, 39) + '…' : t);

function reveal(r: Row | undefined, col: number): void {
  if (col !== ID && ui.hidden.delete(model.cols[col].field)) renderHead();
  if (r && !shown.includes(r)) { ui.q = ''; ($('q') as HTMLInputElement).value = ''; ui.onlyChanged = false; $('only-changed').setAttribute('aria-checked', 'false'); }
  shownFor = '';
  const target = r ?? shown[0];
  if (target) select(target.key, col);
}

$('changes-toggle').addEventListener('click', () => { ui.changesOpen = !ui.changesOpen; renderChanges(); });

$('save').addEventListener('click', () => void save());
$('discard').addEventListener('click', async () => {
  if (!confirm('Throw away the edits you haven\'t saved? The CSV stays as it was last saved.')) return;
  await load('Unsaved edits thrown away.');
});

async function save(): Promise<void> {
  if (!model.dirty || ui.offline) return;
  try {
    const res = await api.save({ ...model.toEdit(), hash });
    hash = res.hash;
    model.markSaved();
    ui.outside = false;
    showBanner();
    changed();
    toast(problems.count
      ? `Saved to ${sheet?.file}. Fix the ${problems.count} problem${problems.count === 1 ? '' : 's'} before pushing.`
      : `Saved to ${sheet?.file}. Run firerow push when you're ready.`);
  } catch (e) {
    if (e instanceof ApiError && e.status === 409 && e.body.hash) { ui.outside = true; showBanner(); }
    handleError(e);
  }
}

// ---------- loading, and watching the file ----------

async function load(message?: string): Promise<void> {
  try {
    sheet = await api.sheet();
  } catch (e) {
    handleError(e);
    return;
  }
  hash = sheet.hash;
  model.load(sheet);
  ui.editing = undefined;
  ed = undefined;
  $('pop').hidden = true;
  ui.outside = false;
  shownFor = '';
  for (const f of [...ui.hidden]) if (!model.cols.some((c) => c.field === f)) ui.hidden.delete(f);
  if (ui.sel && !model.row(ui.sel.key)) ui.sel = undefined;
  if (!ui.sel && model.rows.length) { ui.sel = { key: model.rows[0].key, col: model.cols.length ? 0 : ID }; ui.armed = false; }

  $('title').textContent = sheet.collection;
  $('file').textContent = sheet.file;
  const docs = model.rows.filter((r) => r.status !== 'new').length;
  $('pullinfo').textContent = `${sheet.partial ? 'Partial copy' : 'Whole collection'} · ${docs.toLocaleString()} document${docs === 1 ? '' : 's'} pulled ${timeAgo(sheet.pulledAt)}${sheet.projectId ? ` from ${sheet.projectId}` : ''}`;
  showBanner();
  renderGrid();
  notifyDirty();
  await runCheck();
  if (message) toast(message);
}

async function watchFile(): Promise<void> {
  if (!sheet) return;
  try {
    const now = (await api.hash()).hash;
    if (ui.offline) { ui.offline = false; showBanner(); renderChrome(); }
    if (now === hash) return;
    if (!model.dirty && !ui.editing) await load('Reloaded: the CSV was changed by another program.');
    else if (!ui.outside) { ui.outside = true; showBanner(); }
  } catch (e) {
    handleError(e);
  }
}
setInterval(watchFile, 3000);
window.addEventListener('focus', () => void watchFile());

function showBanner(): void {
  const b = $('banner');
  b.replaceChildren();
  if (ui.offline) {
    b.append(el('span', '', 'firerow isn\'t running anymore, so edits can\'t be saved. Start it again with firerow edit --web, then reload this page.'));
  } else if (ui.outside) {
    b.append(el('span', '', `${sheet?.file} was changed by another program since it was loaded. Saving here would overwrite that, so it's refused. `));
    b.append(button('Reload it (lose my unsaved edits)', 'btn small', () => void load('Reloaded.')));
  }
  b.hidden = !b.childNodes.length;
}

function handleError(e: unknown): void {
  if (e instanceof Offline) {
    if (!ui.offline) { ui.offline = true; showBanner(); renderChrome(); }
    return;
  }
  toast((e as Error).message, true);
}

window.addEventListener('beforeunload', (e) => {
  if (model.dirty) { e.preventDefault(); e.returnValue = ''; }
});

// ---------- misc ----------

let toastTimer: number | undefined;
function toast(text: string, bad = false): void {
  const t = $('toast');
  t.textContent = text;
  t.className = 'toast' + (bad ? ' bad' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), bad ? 8000 : 4000);
}

function timeAgo(iso: string): string {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

if (!api.hasToken()) {
  $('title').textContent = 'Open the link firerow printed';
  $('pullinfo').textContent = 'This page needs the link from firerow edit --web, which carries a one-time key.';
} else {
  void load();
}
