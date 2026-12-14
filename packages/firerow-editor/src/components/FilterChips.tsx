// The active filters, under the toolbar: click one to change it, × to remove it.
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { describe } from '@/filters';
import { useEditor } from '@/store';

export function FilterChips() {
  const s = useEditor();
  if (!s.filters.length) return null;
  const shown = s.shown().length;
  const total = s.model.rows.length;

  return (
    <div className="flex max-h-[68px] flex-none flex-wrap items-center gap-1.5 overflow-y-auto" aria-label="Filters">
      <span className="text-xs text-muted-foreground">Showing {shown.toLocaleString()} of {total.toLocaleString()} rows where</span>
      {s.filters.map((f) => {
        const col = s.model.cols.find((c) => c.field === f.field);
        if (!col) return null;
        return (
          <span key={f.field} className="inline-flex h-7 items-center rounded-full border border-blue-200 bg-blue-50 text-xs text-blue-900 dark:border-blue-900 dark:bg-blue-950/60 dark:text-blue-200">
            <button type="button" className="mono h-full rounded-l-full pr-1 pl-2.5 hover:bg-blue-100 dark:hover:bg-blue-900/60" title="Change this filter" onClick={() => s.openFilter(f.field)}>
              {describe(col, f)}
            </button>
            <button type="button" className="flex h-full items-center rounded-r-full pr-2 pl-1 hover:bg-blue-100 dark:hover:bg-blue-900/60" aria-label={`Remove the filter: ${describe(col, f)}`} onClick={() => s.clearFilter(f.field)}>
              <X className="size-3.5" />
            </button>
          </span>
        );
      })}
      <Button variant="link" size="sm" className="h-7 px-1 text-xs" onClick={() => s.clearFilter()}>Clear all</Button>
    </div>
  );
}
