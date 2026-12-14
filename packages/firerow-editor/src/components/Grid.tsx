// The spreadsheet grid: only the rows in view are drawn, the id and actions columns stay put,
// and a hidden text box takes the keyboard so typing (IME input included) starts editing.
import { Plus, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { toast } from 'sonner';
import { isChanged, type Col, type Row } from '@/model';
import type { FieldType } from '@/protocol';
import { CONFLICT_START, ID, isJson, isNullable, store, useEditor, type Range } from '@/store';
import { AddField } from './AddField';
import { CellPanel } from './CellPanel';
import { ColumnMenu } from './ColumnMenu';
import { FilterPopover } from './FilterPopover';

const ROW_H = 34;
const OVERSCAN = 8;
const GUTTER_W = 40;
const ID_W = 170;
const ADD_W = 44;
const WIDTH: Record<FieldType, number> = {
  string: 190, number: 120, boolean: 110, null: 90, timestamp: 230, geopoint: 170,
  reference: 230, bytes: 160, array: 220, map: 240, any: 200,
};
/** Room for the name, the NEW tag, the type, the sort arrow and the filter button in the header. */
export const colWidth = (c: Col) => Math.max(WIDTH[c.type], Math.min(340, c.field.length * 8 + (c.isNew ? 44 : 0) + 124));

export function Grid() {
  const s = useEditor();
  const box = useRef<HTMLDivElement>(null);
  const sink = useRef<HTMLTextAreaElement>(null);
  const [view, setView] = useState({ top: 0, height: 600 });

  s.focusGrid = () => sink.current?.focus({ preventScroll: true });
  const shown = s.shown();
  const cols = s.visibleCols();
  const model = s.model;

  // Track the scroll position and size, to know which rows to draw.
  useEffect(() => {
    const el = box.current!;
    let queued = false;
    const update = () => { setView({ top: el.scrollTop, height: el.clientHeight }); updateShadows(el); };
    const onScroll = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; update(); }); } };
    el.addEventListener('scroll', onScroll);
    const ro = new ResizeObserver(update);
    ro.observe(el);
    update();
    return () => { el.removeEventListener('scroll', onScroll); ro.disconnect(); };
  }, []);

  // Keep the selected cell in view after keyboard moves and jumps from the changes list.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !s.sel) return;
    const i = shown.findIndex((r) => r.key === s.sel!.key);
    if (i < 0) return;
    const head = 40;
    const y = i * ROW_H;
    if (y < el.scrollTop) el.scrollTop = y;
    else if (y + ROW_H > el.scrollTop + el.clientHeight - head) el.scrollTop = y + ROW_H - el.clientHeight + head;
    if (s.sel.col !== ID) {
      const k = cols.indexOf(s.sel.col);
      let x = GUTTER_W + ID_W;
      for (let n = 0; n < k; n++) x += colWidth(model.cols[cols[n]]);
      const w = colWidth(model.cols[s.sel.col]);
      const frozen = GUTTER_W + ID_W;
      if (x - frozen < el.scrollLeft) el.scrollLeft = x - frozen;
      else if (x + w > el.scrollLeft + el.clientWidth - ADD_W) el.scrollLeft = x + w - el.clientWidth + ADD_W;
    }
    setView({ top: el.scrollTop, height: el.clientHeight });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.scrollSeq]);

  // Columns can be added, hidden or resized by any render: recheck what's scrolled under the frozen ones.
  useLayoutEffect(() => { if (box.current) updateShadows(box.current); });

  const first = Math.max(0, Math.floor(view.top / ROW_H) - OVERSCAN);
  const last = Math.min(shown.length, Math.ceil((view.top + view.height) / ROW_H) + OVERSCAN);
  const widths = cols.map((j) => colWidth(model.cols[j]));
  const tableW = GUTTER_W + ID_W + widths.reduce((a, b) => a + b, 0) + ADD_W;

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (s.editing || e.nativeEvent.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    const page = Math.max(1, Math.floor(view.height / ROW_H) - 1);
    const moves: Record<string, [number, number]> = {
      ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1],
      Home: [0, -999], PageDown: [page, 0], PageUp: [-page, 0],
    };
    if (moves[e.key]) {
      e.preventDefault();
      const [dr, dc] = moves[e.key];
      // Ctrl+arrow jumps to the edge.
      if (mod) s.move(dr && Math.sign(dr) * shown.length, dc && Math.sign(dc) * 999, e.shiftKey);
      else s.move(dr, dc, e.shiftKey);
      return;
    }
    if (e.key === 'Tab') { e.preventDefault(); s.move(0, e.shiftKey ? -1 : 1); return; }
    if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); s.selectAll(); return; }
    if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); s.fillDown(); return; }
    if (e.key === 'Escape' && s.range()) { e.preventDefault(); s.select(s.sel!.key, s.sel!.col, false); return; }
    const r = s.sel && model.row(s.sel.key);
    if (!r || !s.sel) return;
    const col = s.sel.col;
    if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); s.startEdit(); return; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && !mod) {
      e.preventDefault();
      s.clearSelection();
      return;
    }
    if (e.key === ' ' && col !== ID && model.cols[col].type === 'boolean' && s.canEdit(r, col)) {
      e.preventDefault();
      s.setCell(r.key, col, r.cells[col].trim().toLowerCase() === 'true' ? 'false' : 'true');
      s.changed();
    }
    // Other typing reaches onInput / onCompositionEnd, which start editing with it.
  }

  function takeTyped() {
    const el = sink.current!;
    const typed = el.value;
    el.value = '';
    if (typed && !s.editing) s.startEdit(typed);
  }

  function onCellClick(r: Row, col: number, e: React.MouseEvent) {
    if (e.shiftKey && s.sel) { s.select(r.key, col, false, true); return; }
    if (s.armed && s.sel?.key === r.key && s.sel.col === col && !s.editing && !s.range()) s.startEdit();
    else {
      s.select(r.key, col, false);
      // A conflict opens its choices at once.
      if (s.conflict(r, col) && !s.editing) s.startEdit();
    }
  }

  // Dragging across cells selects a block.
  const dragging = useRef(false);
  useEffect(() => {
    const up = () => { dragging.current = false; };
    window.addEventListener('mouseup', up);
    return () => window.removeEventListener('mouseup', up);
  }, []);
  function onCellDown(r: Row, col: number, e: React.MouseEvent) {
    if (e.button !== 0 || e.shiftKey || s.editing) return;
    dragging.current = true;
    if (!(s.sel?.key === r.key && s.sel.col === col)) { e.preventDefault(); s.select(r.key, col, false); s.armed = false; }
  }
  function onCellEnter(r: Row, col: number) {
    if (dragging.current && s.sel && !(s.sel.key === r.key && s.sel.col === col)) s.select(r.key, col, false, true);
  }

  function onCopy(e: React.ClipboardEvent) {
    if (s.editing) return;
    const sel = s.selection();
    if (!sel) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', toTsv(sel.rows.map((r) => sel.cols.map((col) => s.cellText(r, col)))));
    if (sel.rows.length * sel.cols.length > 1) toast(`Copied ${sel.rows.length} × ${sel.cols.length} cells.`);
  }

  function onPaste(e: React.ClipboardEvent) {
    if (s.editing || !s.sel) return;
    e.preventDefault();
    const block = parseTsv(e.clipboardData.getData('text/plain'));
    const all = [ID, ...cols];
    const i0 = shown.findIndex((r) => r.key === s.sel!.key);
    const k0 = all.indexOf(s.sel.col);
    let skipped = 0, set = 0;
    // One value pasted over a selected block fills all of it.
    const range = s.range();
    if (range && block.length === 1 && block[0].length === 1) {
      s.model.batch('paste', () => {
        for (const r of range.rows) for (const col of range.cols) { if (s.canEdit(r, col)) { s.setCell(r.key, col, block[0][0]); set++; } else skipped++; }
      });
      s.changed();
      if (skipped) toast(`Pasted into ${set} cell${set === 1 ? '' : 's'}; ${skipped} left as they were (deleted rows, or existing ids).`);
      return;
    }
    s.model.batch('paste', () => block.forEach((line, di) => {
      const r = shown[i0 + di];
      line.forEach((v, dk) => {
        const col = all[k0 + dk];
        if (!r || col === undefined || !s.canEdit(r, col)) { skipped++; return; }
        s.setCell(r.key, col, v);
        set++;
      });
    }));
    s.changed();
    if (skipped) toast(`Pasted ${set} cell${set === 1 ? '' : 's'}; ${skipped} didn't fit (past the last row or column, deleted rows, or existing ids).`);
  }

  const range = s.range();
  const handlers = { onCellClick, onCellDown, onCellEnter };
  const rows: ReactNode[] = [];
  for (let i = first; i < last; i++) {
    const r = shown[i];
    rows.push(<GridRow key={r.key} r={r} index={i} cols={cols} range={range} {...handlers} />);
  }

  return (
    <div className="grid-box">
      <div ref={box} className="sheet-grid" aria-label="Documents" onCopy={onCopy} onPaste={onPaste}>
        <textarea
          ref={sink}
          className="sink"
          aria-label="Selected cell: type to edit, arrow keys to move"
          autoComplete="off"
          spellCheck={false}
          onKeyDown={onKeyDown}
          onInput={(e) => { if (!(e.nativeEvent as InputEvent).isComposing) takeTyped(); }}
          onCompositionEnd={takeTyped}
        />
        <table className="t" role="grid" style={{ width: tableW }}>
          <colgroup>
            <col style={{ width: GUTTER_W }} />
            <col style={{ width: ID_W }} />
            {widths.map((w, n) => <col key={cols[n]} style={{ width: w }} />)}
            <col style={{ width: ADD_W }} />
          </colgroup>
          <thead>
            <tr>
              <th className="gutter" aria-label="Actions" />
              <th className="idcol" scope="col"><span className="name">{s.idName}</span><span className="type">{s.model.paths ? 'path' : 'id'}</span>{s.sort && <button type="button" className="clear-sort" onClick={() => s.setSort(undefined)} title="Show rows in the CSV's order">unsort</button>}</th>
              {cols.map((j) => {
                const c = model.cols[j];
                return (
                  <th key={j} scope="col" title={`${c.field} · ${c.guessed ? 'each value\'s type is guessed' : c.type}`}
                    aria-sort={s.sort?.field === c.field ? (s.sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
                    <div className="th-inner">
                      <ColumnMenu col={c} j={j} />
                      <FilterPopover col={c} />
                    </div>
                  </th>
                );
              })}
              <th className="addcol"><AddField><button type="button" className="add-btn" aria-label="Add a field" title="Add a field"><Plus className="size-4" /></button></AddField></th>
            </tr>
          </thead>
          <tbody>
            {first > 0 && <tr className="spacer" style={{ height: first * ROW_H }}><td /></tr>}
            {rows}
            {last < shown.length && <tr className="spacer" style={{ height: (shown.length - last) * ROW_H }}><td /></tr>}
          </tbody>
        </table>
        {shown.length === 0 && (
          <p className="p-6 text-center text-muted-foreground">
            {model.rows.length === 0 ? 'No documents yet. Add one with "New document".' : s.filters.length ? 'No rows match the filters.' : s.onlyChanged ? 'No changed rows.' : 'No rows match the search.'}
          </p>
        )}
      </div>
      <div className="flex flex-none items-center gap-3 border-t border-border/60 px-2 py-1">
        {!model.fixedRows && <button type="button" className="ghost-btn" onClick={() => s.addDocument()}><Plus className="size-4" /> New document</button>}
        <span className="text-xs text-muted-foreground">
          {shown.length === model.rows.length
            ? `${model.rows.length.toLocaleString()} rows`
            : `${shown.length.toLocaleString()} of ${model.rows.length.toLocaleString()} rows`}
        </span>
      </div>
      <CellPanel gridBox={box} />
    </div>
  );
}

/** Shadows on the frozen columns, only when columns are scrolled under them. */
function updateShadows(el: HTMLElement) {
  el.classList.toggle('shadow-l', el.scrollLeft > 0);
  el.classList.toggle('shadow-r', el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
}

type CellHandler = (r: Row, col: number, e: React.MouseEvent) => void;

function GridRow({ r, index, cols, range, onCellClick, onCellDown, onCellEnter }: {
  r: Row; index: number; cols: number[]; range?: Range; onCellClick: CellHandler; onCellDown: CellHandler; onCellEnter: (r: Row, col: number) => void;
}) {
  const s = useEditor();
  const rowProblems = s.problems.row(r.key);
  const sel = (col: number) => s.sel?.key === r.key && s.sel.col === col;
  const inRange = (col: number) => !!range && range.keys.has(r.key) && range.colSet.has(col);
  const mouse = (col: number) => ({
    onClick: (e: React.MouseEvent) => onCellClick(r, col, e),
    onMouseDown: (e: React.MouseEvent) => onCellDown(r, col, e),
    onMouseEnter: () => onCellEnter(r, col),
  });
  const editing = (col: number) => s.editing?.key === r.key && s.editing.col === col;
  const act = r.status === 'deleted' ? 'Restore this document' : r.status === 'new' ? 'Remove this new document' : 'Delete this document';

  return (
    <tr className={r.status} data-key={r.key} aria-rowindex={index + 2}>
      <td className="gutter">
        {!s.model.fixedRows && <button
          type="button"
          className="row-act"
          title={act}
          aria-label={act + (r.id ? ` (${r.id})` : '')}
          onClick={() => { if (r.status === 'deleted') s.model.restoreRow(r.key); else s.model.deleteRow(r.key); s.changed(); }}
        >
          {r.status === 'deleted' ? <RotateCcw className="size-3.5" /> : <Trash2 className="size-3.5" />}
        </button>}
      </td>
      <td
        className={cls('idcol cell', r.status === 'new' && 'editable', rowProblems.length > 0 && 'error', inRange(ID) && 'in-range', sel(ID) && 'sel', editing(ID) && 'editing')}
        title={rowProblems.join('\n') || undefined}
        aria-selected={sel(ID) || inRange(ID) || undefined}
        data-col={ID}
        {...mouse(ID)}
        onDoubleClick={() => !s.editing && s.startEdit()}
      >
        {editing(ID) ? <CellInput mono /> : (
          <span className="id-line">
            <span className={cls('id-text mono', !r.id && 'faint italic')}>{r.id || (r.status === 'new' ? 'auto id' : '')}</span>
            {r.status === 'new' && s.model.paths && r.id.trim().endsWith('/') && <span className="mono faint italic">auto id</span>}
            {r.status !== 'kept' && <span className={`tag ${r.status}`}>{r.status}</span>}
          </span>
        )}
      </td>
      {cols.map((j) => {
        const c = s.model.cols[j];
        const err = s.problems.cell(r.key, j);
        const isEd = editing(j) && !isJson(c);
        return (
          <td
            key={j}
            className={cls('cell', isChanged(r, j) && 'changed', err && 'error', inRange(j) && 'in-range', sel(j) && 'sel', isEd && 'editing')}
            title={err}
            aria-selected={sel(j) || inRange(j) || undefined}
            data-col={j}
            {...mouse(j)}
            onDoubleClick={() => !s.editing && s.startEdit()}
          >
            {isEd ? <CellInput mono={c.type !== 'string'} /> : <Value c={c} text={r.cells[j]} />}
          </td>
        );
      })}
      <td className="addcol" />
    </tr>
  );
}

/** The text box inside the cell being edited. */
export function CellInput({ mono }: { mono?: boolean }) {
  const s = useEditor();
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  return (
    <input
      ref={ref}
      className={cls('cell-input', mono && 'mono')}
      value={s.editing?.text ?? ''}
      placeholder={s.editing?.col === ID ? (s.model.paths ? '<collection>/<id>, or <collection>/ for an auto id' : 'auto id') : undefined}
      aria-label={s.editing?.col === ID ? 'Document id' : `${s.model.cols[s.editing!.col]?.field}`}
      spellCheck={false}
      onChange={(e) => s.setEditText(e.target.value)}
      onKeyDown={(e) => editKeys(e, false)}
      onBlur={commitOnBlur}
    />
  );
}

/** Keys shared by the cell's text box and the panel's JSON box. */
export function editKeys(e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>, textarea: boolean) {
  const s = store;
  if (e.nativeEvent.isComposing) return;
  if (e.key === 'Escape') { e.preventDefault(); s.cancelEdit(); }
  else if (e.key === 'Enter' && (!textarea || e.ctrlKey || e.metaKey)) { e.preventDefault(); s.commitEdit(); s.move(1, 0); }
  else if (e.key === 'Tab') { e.preventDefault(); s.commitEdit(); s.move(0, e.shiftKey ? -1 : 1); }
}

/** Leaving the editor for the panel's own buttons keeps editing; anywhere else commits. */
export function commitOnBlur() {
  setTimeout(() => {
    const s = store;
    const active = document.activeElement;
    if (s.editing && !active?.closest('.cell-panel') && !active?.classList.contains('cell-input')) s.commitEdit(false);
  }, 0);
}

function Value({ c, text }: { c: Col; text: string }) {
  if (text === '') return <span className="chip faint">missing</span>;
  if (text.trimStart().startsWith(CONFLICT_START)) return <span className="chip conflict">conflict · choose a value</span>;
  if (text === '""' && (c.type === 'string' || c.guessed)) return <span className="chip" title="Empty text">""</span>;
  if (text.trim() === 'null' && isNullable(c)) return <span className="chip">null</span>;
  if (c.type === 'boolean') {
    const on = text.trim().toLowerCase() === 'true';
    return <span className={cls('bool', on && 'on')}><span className="box">{on ? '✓' : ''}</span><span>{text.trim()}</span></span>;
  }
  return <span className={cls('val', c.type === 'number' && 'num', c.type !== 'string' && 'mono')}>{text}</span>;
}

const cls = (...parts: (string | false | undefined | null)[]) => parts.filter(Boolean).join(' ');

/** Cells as tab-separated text, quoting the ones with tabs, line breaks or quotes (as spreadsheets do). */
export function toTsv(rows: string[][]): string {
  const cell = (t: string) => (/[\t\n\r"]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t);
  return rows.map((r) => r.map(cell).join('\t')).join('\n');
}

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
