// "+" in the grid's last header cell: add a field, optionally with a value for existing documents.
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { fieldNameError } from '@/model';
import type { FieldType } from '@/protocol';
import { useEditor } from '@/store';

export type Choice = FieldType | 'auto';
export const TYPES: { value: Choice; label: string }[] = [
  { value: 'string', label: 'string' }, { value: 'number', label: 'number' }, { value: 'boolean', label: 'boolean' },
  { value: 'timestamp', label: 'timestamp' }, { value: 'geopoint', label: 'geopoint' }, { value: 'reference', label: 'reference' },
  { value: 'array', label: 'array' }, { value: 'map', label: 'map' }, { value: 'auto', label: 'auto (guess each value)' },
];
type Mode = 'missing' | 'null' | 'value';

export function AddField({ children }: { children: ReactNode }) {
  const s = useEditor();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [type, setType] = useState<Choice>('string');
  const [mode, setMode] = useState<Mode>('missing');
  const [value, setValue] = useState('');
  const [err, setErr] = useState('');

  function reset(next: boolean) {
    if (next) {
      if (s.editing) s.commitEdit(false);
      setName(''); setType('string'); setMode('missing'); setValue(''); setErr('');
    }
    setOpen(next);
  }

  function submit() {
    const problem = fieldNameError(name, s.model.cols);
    if (problem) { setErr(problem); return; }
    if (mode === 'value' && value === '') { setErr('Type the value, or pick "No field".'); return; }
    s.addField(name, type, mode === 'missing' ? '' : mode === 'null' ? 'null' : value);
    setOpen(false);
  }

  const docs = s.model.rows.filter((r) => r.status !== 'deleted').length;
  const placeholder = type === 'boolean' ? 'true or false' : type === 'array' ? '[]' : type === 'map' ? '{}' : type === 'number' ? '0' : 'value';

  return (
    <Popover open={open} onOpenChange={reset}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align="end" className="w-80" onOpenAutoFocus={(e) => { e.preventDefault(); document.getElementById('new-field-name')?.focus(); }}>
        <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <h3 className="text-sm font-semibold">Add a field</h3>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-field-name">Name</Label>
            <Input id="new-field-name" className="mono" placeholder="fieldName" value={name} autoComplete="off" onChange={(e) => { setName(e.target.value); setErr(''); }} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-field-type">Type</Label>
            <Select value={type} onValueChange={(v) => { setType(v as Choice); if (v === 'string' && mode === 'null') setMode('missing'); }}>
              <SelectTrigger id="new-field-type" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>{TYPES.map((t) => <SelectItem key={t.value} value={t.value}>{t.label}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label>Existing documents get</Label>
            <ToggleGroup type="single" variant="outline" size="sm" value={mode} onValueChange={(v) => {
              if (!v) return;
              setMode(v as Mode); setErr('');
              if (v === 'value') setTimeout(() => document.getElementById('new-field-value')?.focus(), 0);
            }}>
              <ToggleGroupItem value="missing">No field</ToggleGroupItem>
              {type !== 'string' && <ToggleGroupItem value="null" className="mono">null</ToggleGroupItem>}
              <ToggleGroupItem value="value">A value</ToggleGroupItem>
            </ToggleGroup>
            {mode === 'value' && (
              <Input id="new-field-value" className="mono" aria-label="Value for existing documents" placeholder={placeholder} value={value} onChange={(e) => { setValue(e.target.value); setErr(''); }} />
            )}
          </div>
          {err && <p className="rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive">{err}</p>}
          <p className="text-xs text-muted-foreground">
            {mode === 'missing'
              ? 'Push won\'t touch existing documents; only the ones you fill in get the field.'
              : `Push writes it to all ${docs.toLocaleString()} documents in this sheet.`}
          </p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit">Add field</Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
