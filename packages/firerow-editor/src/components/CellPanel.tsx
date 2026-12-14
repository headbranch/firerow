// The panel under the cell being edited: what the field is, shortcuts for special values,
// the pulled value, and any problem with what's typed.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Button } from '@/components/ui/button';
import { ID, hint, isJson, isNullable, typeLabel, useEditor } from '@/store';
import { commitOnBlur, editKeys } from './Grid';

export function CellPanel({ gridBox }: { gridBox: RefObject<HTMLDivElement | null> }) {
  const s = useEditor();
  const panel = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; hidden: boolean }>({ left: 0, top: 0, hidden: true });
  const e = s.editing;

  // Follow the cell as the grid scrolls or the window resizes.
  useLayoutEffect(() => {
    if (!e) return;
    const place = () => {
      const td = gridBox.current?.querySelector<HTMLElement>(`tr[data-key="${e.key}"] td[data-col="${e.col}"]`);
      const p = panel.current;
      if (!td || !p || !gridBox.current) { setPos((x) => ({ ...x, hidden: true })); return; }
      const cell = td.getBoundingClientRect();
      const box = gridBox.current.getBoundingClientRect();
      const w = p.offsetWidth, h = p.offsetHeight;
      let top = cell.bottom + 4;
      if (top + h > window.innerHeight - 8) top = Math.max(8, cell.top - h - 4);
      const left = Math.max(8, Math.min(cell.left, window.innerWidth - w - 8));
      setPos({ left, top, hidden: cell.bottom < box.top || cell.top > box.bottom });
    };
    place();
    const grid = gridBox.current;
    grid?.addEventListener('scroll', place);
    window.addEventListener('resize', place);
    return () => { grid?.removeEventListener('scroll', place); window.removeEventListener('resize', place); };
  }, [e?.key, e?.col, s.problems, gridBox]);

  if (!e) return null;
  const r = s.model.row(e.key);
  if (!r) return null;
  const c = e.col === ID ? undefined : s.model.cols[e.col];
  const err = e.col === ID ? s.problems.row(r.key).join(' ') : s.problems.cell(r.key, e.col);
  const json = c && isJson(c);
  const pulled = c && r.status === 'kept' && r.pulled ? r.pulled[e.col] : undefined;
  const conflict = s.conflict(r, e.col);
  const keep = (text: string) => () => s.commitEdit(true, text);
  // Buttons keep focus in the text box, so the edit stays open until one is clicked.
  const noFocus = (ev: React.MouseEvent) => ev.preventDefault();

  return (
    <div
      ref={panel}
      className="cell-panel fixed z-50 flex max-h-[360px] w-80 flex-col gap-2 overflow-y-auto rounded-lg border bg-popover p-3 text-sm shadow-lg"
      style={{ left: pos.left, top: pos.top, visibility: pos.hidden ? 'hidden' : undefined }}
      role="dialog"
      aria-label={c ? c.field : s.model.paths ? 'Document path' : 'Document id'}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="mono truncate text-muted-foreground">{c ? `${c.field} · ${typeLabel(c)}` : s.model.paths ? '_path · document path' : '_id · document id'}</span>
        {c && (
          <Button size="sm" variant="outline" className="h-7 text-destructive" onMouseDown={noFocus} onClick={keep('')} title="This document will have no such field (Delete key)">
            Remove field
          </Button>
        )}
      </div>

      {conflict && (
        <div className="flex flex-col gap-1.5 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs dark:border-amber-800 dark:bg-amber-950/60">
          <p className="text-amber-900 dark:text-amber-200">You changed this field, and so did someone in Firestore since your last pull. Pick the value to keep, or type another.</p>
          <ConflictChoice label="Yours" text={conflict.local} onMouseDown={noFocus} onClick={keep(conflict.local)} />
          <ConflictChoice label="Firestore's" text={conflict.remote} onMouseDown={noFocus} onClick={keep(conflict.remote)} />
        </div>
      )}

      {json && <JsonBox />}

      {err && <p className="rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive">{err}</p>}

      {!c ? (
        <p className="text-xs text-muted-foreground">Leave it blank and Firestore picks an id when you push. Ids can't contain "/".</p>
      ) : (
        <>
          {e.start === '' && <p className="text-xs text-muted-foreground">This document has no {c.field} field. Push leaves it that way unless you set a value.</p>}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted-foreground">Set to</span>
            {c.type === 'boolean' && (
              <>
                <Pill onMouseDown={noFocus} onClick={keep('true')}>true</Pill>
                <Pill onMouseDown={noFocus} onClick={keep('false')}>false</Pill>
              </>
            )}
            {(c.type === 'string' || c.guessed) && <Pill onMouseDown={noFocus} onClick={keep('""')}>"" empty text</Pill>}
            {isNullable(c) && <Pill onMouseDown={noFocus} onClick={keep('null')}>null</Pill>}
          </div>
          {pulled !== undefined && pulled !== e.start && (
            <div className="flex flex-wrap items-center gap-1 text-xs">
              <span className="text-muted-foreground">Pulled:</span>
              <span className="mono">{pulled === '' ? 'missing' : pulled}</span>
              <Button variant="link" size="sm" className="h-auto px-1 py-0 text-xs" onMouseDown={noFocus} onClick={keep(pulled)}>Revert</Button>
            </div>
          )}
          <p className="text-xs text-muted-foreground">{hint(c)}</p>
        </>
      )}
      <p className="text-xs text-muted-foreground">{json ? 'Ctrl+Enter keeps · Esc undoes' : 'Enter keeps · Tab next · Esc undoes'}</p>
    </div>
  );
}

function ConflictChoice({ label, text, ...props }: { label: string; text: string } & React.ComponentProps<'button'>) {
  return (
    <button type="button" className="flex items-center gap-2 rounded-md border bg-[var(--cell)] px-2 py-1.5 text-left hover:border-primary hover:bg-accent" {...props}>
      <span className="w-16 flex-none text-muted-foreground">{label}</span>
      <span className={text === '' ? 'italic text-muted-foreground' : 'mono truncate'}>{text === '' ? 'missing (no such field)' : text}</span>
    </button>
  );
}

function Pill(props: React.ComponentProps<'button'>) {
  return <Button type="button" variant="outline" size="sm" className="mono h-6 rounded-full px-2.5 text-xs" {...props} />;
}

function JsonBox() {
  const s = useEditor();
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  return (
    <textarea
      ref={ref}
      className="cell-input mono min-h-28 max-h-52 w-full resize-y rounded-md border p-2"
      value={s.editing?.text ?? ''}
      aria-label={`${s.model.cols[s.editing!.col]?.field} as JSON`}
      spellCheck={false}
      onChange={(ev) => s.setEditText(ev.target.value)}
      onKeyDown={(ev) => editKeys(ev, true)}
      onBlur={commitOnBlur}
    />
  );
}
