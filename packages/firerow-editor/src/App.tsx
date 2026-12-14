import { useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { api } from './api';
import { Changes } from './components/Changes';
import { FilterChips } from './components/FilterChips';
import { Grid } from './components/Grid';
import { ThemeMenu } from './components/ThemeMenu';
import { Toolbar } from './components/Toolbar';
import { timeAgo, useEditor } from './store';

export function App() {
  const s = useEditor();

  useEffect(() => {
    if (!api.hasToken()) return;
    void s.load();
    const timer = setInterval(() => void s.watchFile(), 3000);
    const onFocus = () => void s.watchFile();
    const onUnload = (e: BeforeUnloadEvent) => { if (s.model.dirty) { e.preventDefault(); e.returnValue = ''; } };
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if (k === 's') { e.preventDefault(); void s.save(); return; }
      // Inside a text box, the browser's own undo applies.
      if ((e.target as HTMLElement).matches('input, textarea:not(.sink), select')) return;
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); s.undo(false); }
      else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); s.undo(true); }
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('beforeunload', onUnload);
    document.addEventListener('keydown', onKey);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('beforeunload', onUnload);
      document.removeEventListener('keydown', onKey);
    };
  }, [s]);

  useEffect(() => {
    document.title = `${s.model.dirty ? '● ' : ''}${s.sheet?.collection ?? 'firerow'} · firerow`;
  });

  const sheet = s.sheet;
  const docs = s.model.rows.filter((r) => r.status !== 'new').length;
  const saved = s.offline ? ['firerow stopped', 'bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200'] : s.model.dirty ? ['Unsaved edits', 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200'] : ['Saved', 'bg-green-100 text-green-900 dark:bg-green-950 dark:text-green-200'];

  return (
    <div className="shell">
      <header className="flex flex-none items-center gap-2 border-b bg-background px-5 py-2.5">
        <span className="size-3.5 rounded-[3px] bg-gradient-to-b from-red-500 to-amber-400" aria-hidden="true" />
        <strong>firerow</strong>
        <span className="text-muted-foreground/60" aria-hidden="true">/</span>
        <span className="mono truncate text-muted-foreground">{sheet?.file}</span>
        <span className="flex-1" />
        {sheet && <span role="status" className={`rounded-full px-2 py-0.5 text-xs ${saved[1]}`}>{saved[0]}</span>}
        <ThemeMenu />
      </header>

      <main className="flex min-h-0 flex-1 flex-col gap-2.5 px-5 pt-3.5 pb-4">
        {!api.hasToken() ? (
          <div>
            <h1 className="mono text-xl font-semibold">Open the link firerow printed</h1>
            <p className="text-muted-foreground">This page needs the link from <code>firerow edit --web</code>, which carries a one-time key.</p>
          </div>
        ) : (
          <>
            <div className="flex flex-none flex-wrap items-baseline gap-x-3.5 gap-y-1">
              <h1 className="mono text-xl font-semibold">{sheet?.collection ?? 'Loading…'}</h1>
              {sheet && (
                <p className="text-muted-foreground">
                  {sheet.documents
                    ? `Only these documents, from ${sheet.collections!.length === 1 ? sheet.collections![0].name : `${sheet.collections!.length} collections`}`
                    : sheet.collections
                    ? `${sheet.collections.length} collections${sheet.partial ? ', some partly pulled' : ''}`
                    : sheet.partial ? 'Partial copy' : 'Whole collection'} · {docs.toLocaleString()} document{docs === 1 ? '' : 's'} pulled {timeAgo(sheet.pulledAt)}
                  {sheet.projectId ? ` from ${sheet.projectId}` : ''}
                </p>
              )}
            </div>
            <Toolbar />
            <FilterChips />
            <p className="-mt-0.5 flex-none text-xs text-muted-foreground">
              Click a selected cell, double-click, press Enter or just type to edit. Delete removes the field. Paste ranges from a spreadsheet with Ctrl+V.
            </p>
            {(s.offline || s.outside) && (
              <div role="alert" className="flex flex-none flex-wrap items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-900 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200">
                {s.offline ? (
                  <span>firerow isn't running anymore, so edits can't be saved. Start it again with <code>firerow edit --web</code>, then reload this page.</span>
                ) : (
                  <>
                    <span>{sheet?.collections ? 'One of the CSVs' : sheet?.file} was changed by another program since it was loaded. Saving here would overwrite that, so it's refused.</span>
                    <Button size="sm" variant="outline" onClick={() => void s.load('Reloaded.')}>Reload it (lose my unsaved edits)</Button>
                  </>
                )}
              </div>
            )}
            <Grid />
            <Legend />
            <Changes />
          </>
        )}
      </main>
    </div>
  );
}

function Legend() {
  const swatch = (kind: string) => <span className="size-3 rounded-[3px] border" style={{ background: `var(--${kind})`, borderColor: `var(--${kind}-line)` }} />;
  const items = [
    [swatch('changed'), 'Changed since pull'],
    [swatch('new'), 'New'],
    [swatch('deleted'), 'Deleted'],
    [<span className="size-3 rounded-[3px] border border-[var(--error)] bg-[var(--error-soft)]" />, 'Needs fixing'],
    [<span className="chip faint">missing</span>, 'No such field'],
    [<span className="chip">""</span>, 'Empty text'],
    [<span className="chip">null</span>, 'Null'],
  ] as const;
  return (
    <div className="flex flex-none flex-wrap items-center gap-y-1.5 text-xs text-muted-foreground" aria-label="Legend">
      {items.map(([mark, label], i) => (
        <span key={label} className={`inline-flex items-center gap-1.5 px-3 ${i ? 'border-l' : 'pl-0.5'}`}>{mark}{label}</span>
      ))}
    </div>
  );
}
