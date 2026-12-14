// Changes since the pull, what push would do, and the Save / Discard buttons.
import { ChevronDown, ChevronUp } from 'lucide-react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { isChanged, type Row } from '@/model';
import type { PlanSummary } from '@/protocol';
import { ID, typeLabel, useEditor } from '@/store';

const MAX = 300;
const MARK_COLOR = { '~': 'text-amber-600 dark:text-amber-400', '+': 'text-green-700 dark:text-green-400', '-': 'text-red-800 dark:text-red-400', '!': 'text-destructive' } as const;
type Mark = keyof typeof MARK_COLOR;
/* A real minus sign: a hyphen stays tiny however big the text is. */
const MARK_GLYPH: Record<Mark, string> = { '~': '~', '+': '+', '-': '−', '!': '!' };
interface Item { mark: Mark; who: string; field: string; text: string; go?: () => void }

export function Changes() {
  const s = useEditor();
  const items: Item[] = [];
  let total = 0;
  const add = (mark: Mark, who: string, field: string, text: string, go?: () => void) => {
    total++;
    if (items.length < MAX) items.push({ mark, who, field, text, go });
  };

  if (s.changesOpen) {
    for (const m of s.problems.general) add('!', '', '', m);
    s.model.cols.forEach((c, j) => {
      const go = () => s.reveal(undefined, j);
      if (c.isNew) add('+', '', c.field, `new field (${typeLabel(c)})`, go);
      if (c.pulledField && c.pulledField !== c.field) add('~', '', c.field, `field renamed from ${c.pulledField}`, go);
      if (c.pulledType && (c.pulledType !== c.type || c.guessed)) add('~', '', c.field, `type ${c.pulledType} → ${typeLabel(c)}`, go);
    });
    for (const r of s.model.rows) {
      const who = r.id || '(new)';
      const go = (col: number, row: Row = r) => () => s.reveal(row, col);
      for (const m of s.problems.row(r.key)) add('!', who, '', m, go(ID));
      if (r.status === 'new') add('+', who, '', s.model.blankId(r.id) ? 'new document (auto id)' : 'new document', go(ID));
      else if (r.status === 'deleted') add('-', who, '', 'deleted', go(ID));
      r.cells.forEach((text, j) => {
        const err = s.problems.cell(r.key, j);
        if (err) add('!', who, s.model.cols[j].field, err, go(j));
        else if (isChanged(r, j)) add('~', who, s.model.cols[j].field, `${short(r.pulled![j])} → ${short(text)}`, go(j));
      });
    }
  }

  const n = s.problems.count;
  const summary = s.checking ? 'Checking…'
    : n ? 'Push will refuse this sheet until these are fixed. Saving still works.'
      : s.plan ? describePlan(s.plan) : '';

  return (
    <section aria-labelledby="changes-title" className="flex-none rounded-xl border border-[var(--panel-line)] bg-card shadow-sm">
      {/* The list opens above the bar, so Save stays put at the bottom. */}
      {s.changesOpen && (
        <ul id="change-list" className="max-h-[min(200px,24vh)] overflow-y-auto rounded-t-xl border-b border-[var(--well-line)] bg-[var(--well)] px-1.5 pt-1.5 pb-1">
          {items.map((it, i) => (
            <li key={i}>
              <button type="button" disabled={!it.go} onClick={it.go} className="flex w-full gap-2.5 rounded px-1.5 py-0.5 text-left text-[13px] hover:bg-black/[.045] dark:hover:bg-white/[.06] disabled:cursor-default disabled:hover:bg-transparent">
                <span aria-hidden="true" className={`w-4 flex-none text-center text-[17px] leading-[18px] font-bold ${MARK_COLOR[it.mark]}`}>{MARK_GLYPH[it.mark]}</span>
                <span className="mono max-w-44 flex-none truncate">{it.who}</span>
                <span className="mono flex-none text-muted-foreground">{it.field}</span>
                <span className={`min-w-0 flex-1 truncate ${it.mark === '!' ? 'text-destructive' : ''}`}>{it.text}</span>
              </button>
            </li>
          ))}
          {total > items.length && <li className="px-1.5 text-xs text-muted-foreground">…and {(total - items.length).toLocaleString()} more. Use "Changed rows only" to see them in the grid.</li>}
          {!total && <li className="px-1.5 text-xs text-muted-foreground">No changes since the pull.</li>}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2 px-2.5 py-2">
        <Button
          variant="ghost"
          size="icon"
          className="size-8"
          aria-expanded={s.changesOpen}
          aria-controls="change-list"
          aria-label={s.changesOpen ? 'Hide the changes' : 'Show the changes'}
          onClick={() => { s.changesOpen = !s.changesOpen; s.emit(); }}
        >
          {s.changesOpen ? <ChevronDown /> : <ChevronUp />}
        </Button>
        <div className="flex min-w-0 flex-col">
          <h2 id="changes-title" className="text-sm font-semibold">Changes since pull</h2>
          <span className="text-xs text-muted-foreground">{summary}</span>
        </div>
        {n > 0 && <Badge variant="destructive">{n} to fix</Badge>}
        <ConflictBar />
        <span className="flex-1" />
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="outline" disabled={!s.model.dirty || s.offline}>Discard unsaved edits</Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Throw away your unsaved edits?</AlertDialogTitle>
              <AlertDialogDescription>The sheet goes back to the CSV as it was last saved. Edits saved earlier stay.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep editing</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={() => void s.load('Unsaved edits thrown away.')}>Discard</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <Button title="Ctrl+S" disabled={!s.model.dirty || s.offline} onClick={() => void s.save()}>Save</Button>
      </div>
    </section>
  );
}

const short = (t: string) => (t === '' ? 'missing' : t.length > 40 ? t.slice(0, 39) + '…' : t);

function describePlan(p: PlanSummary): string {
  const parts: string[] = [];
  if (p.creates) parts.push(`create ${p.creates}`);
  if (p.updates) parts.push(`update ${p.updates}`);
  if (p.deletes) parts.push(`delete ${p.deletes}`);
  const docs = p.creates + p.updates + p.deletes;
  let text = parts.length ? `Push would ${parts.join(', ')} document${docs === 1 ? '' : 's'}.` : 'Nothing to push.';
  if (p.renames.length) text += ` Renamed: ${p.renames.map((r) => `${r.from} → ${r.to}`).join(', ')}.`;
  if (p.droppedColumns.length) text += ` Columns removed from the CSV (left in Firestore unless you push with --delete-fields): ${p.droppedColumns.join(', ')}.`;
  return text + ' Same as firerow status.';
}

/** Resolve every merge conflict at once. */
function ConflictBar() {
  const s = useEditor();
  const open = s.openConflicts().length;
  if (!open) return null;
  return (
    <span className="flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 py-0.5 pr-0.5 pl-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200">
      {open} conflict{open === 1 ? '' : 's'} from the last pull:
      <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => s.resolveAll('local')}>keep all mine</Button>
      <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => s.resolveAll('remote')}>take all Firestore's</Button>
    </span>
  );
}
