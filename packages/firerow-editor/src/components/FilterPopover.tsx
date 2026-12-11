// The funnel in a column header: filter rows by that column's value.
import { ListFilter } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { filterError, needsValue, opLabel, stateOps, valueOps, type FilterOp } from '@/filters';
import type { Col } from '@/model';
import { typeLabel, useEditor } from '@/store';

export function FilterPopover({ col }: { col: Col }) {
  const s = useEditor();
  const current = s.filters.find((f) => f.field === col.field);
  const open = s.filterOpen === col.field;
  const [op, setOp] = useState<FilterOp | undefined>(current?.op);
  const [value, setValue] = useState(current?.value ?? '');
  const [err, setErr] = useState('');

  function setOpen(next: boolean) {
    if (next) {
      if (s.editing) s.commitEdit(false);
      setOp(current?.op);
      setValue(current?.value ?? '');
      setErr('');
    }
    s.filterOpen = next ? col.field : undefined;
    s.emit();
  }

  function apply(chosen = op) {
    if (!chosen) { setErr('Pick a condition.'); return; }
    const problem = filterError(col, chosen, value);
    if (problem) { setErr(problem); return; }
    s.setFilter({ field: col.field, op: chosen, value: needsValue(chosen) ? value : '' });
    setOpen(false);
  }

  function pick(next: FilterOp) {
    setOp(next);
    setErr('');
    // Conditions without a value apply at once.
    if (!needsValue(next)) apply(next);
    else setTimeout(() => document.getElementById(`filter-value-${col.field}`)?.focus(), 0);
  }

  const values = valueOps(col);
  const placeholder = col.type === 'timestamp' ? '2024-05-01' : col.type === 'number' ? '0' : 'value';

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`filter-btn${current ? ' on' : ''}`}
          aria-label={current ? `Change the filter on ${col.field}` : `Filter by ${col.field}`}
          title={current ? 'Filtered' : 'Filter'}
          onClick={(e) => e.stopPropagation()}
        >
          <ListFilter className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72" onOpenAutoFocus={(e) => e.preventDefault()}>
        <form className="flex flex-col gap-3 text-sm" onSubmit={(e) => { e.preventDefault(); apply(); }}>
          <span className="mono text-muted-foreground">{col.field} · {typeLabel(col)}</span>
          <OpGroup label="Show rows where it" ops={stateOps(col)} col={col} op={op} onPick={pick} />
          {values.length > 0 && <OpGroup label={values.length && values.every((o) => !needsValue(o)) ? 'Or where it' : 'Or where the value'} ops={values} col={col} op={op} onPick={pick} />}
          {op && needsValue(op) && (
            <Input
              id={`filter-value-${col.field}`}
              className="mono"
              aria-label={`${col.field} ${opLabel(col, op)}`}
              placeholder={placeholder}
              value={value}
              onChange={(e) => { setValue(e.target.value); setErr(''); }}
            />
          )}
          {err && <p className="rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive">{err}</p>}
          {values.some(needsValue) && <p className="text-xs text-muted-foreground">Comparisons only look at cells with a value: missing and null cells never match them.</p>}
          <div className="flex justify-end gap-2">
            {current && <Button type="button" variant="outline" onClick={() => { s.clearFilter(col.field); setOpen(false); }}>Clear</Button>}
            {op && needsValue(op) && <Button type="submit">Apply</Button>}
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

function OpGroup({ label, ops, col, op, onPick }: { label: string; ops: FilterOp[]; col: Col; op?: FilterOp; onPick: (op: FilterOp) => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      <div className="flex flex-wrap gap-1.5">
        {ops.map((o) => (
          <Button
            key={o}
            type="button"
            size="sm"
            variant={op === o ? 'default' : 'outline'}
            className="h-7 rounded-full px-2.5 text-xs"
            aria-pressed={op === o}
            onClick={() => onPick(o)}
          >
            {opLabel(col, o)}
          </Button>
        ))}
      </div>
    </div>
  );
}
