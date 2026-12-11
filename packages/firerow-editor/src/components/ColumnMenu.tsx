// A column header's menu: sort, rename the field, change its type, hide it, or delete it.
import { ArrowDown, ArrowUp, ChevronDown, EyeOff, Pencil, Trash2, Type } from 'lucide-react';
import { useState } from 'react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
  DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import type { Col } from '@/model';
import { typeLabel, useEditor } from '@/store';
import { TYPES, type Choice } from './AddField';

/** How a sort reads for a column's type. */
export function sortLabels(c: Col): [string, string] {
  if (c.type === 'number') return ['smallest first', 'largest first'];
  if (c.type === 'timestamp') return ['oldest first', 'newest first'];
  if (c.type === 'boolean') return ['false first', 'true first'];
  return ['A → Z', 'Z → A'];
}

export function ColumnMenu({ col, j }: { col: Col; j: number }) {
  const s = useEditor();
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(col.field);
  const [err, setErr] = useState('');
  const [deleting, setDeleting] = useState(false);
  const sorted = s.sort?.field === col.field ? s.sort.dir : undefined;
  const [asc, desc] = sortLabels(col);
  const typeChoice: Choice = col.guessed ? 'auto' : col.type;

  function rename(e: React.FormEvent) {
    e.preventDefault();
    const problem = s.renameField(j, name.trim());
    if (problem) { setErr(problem); return; }
    setRenaming(false);
  }

  const withField = deleting ? s.countWithField(j) : 0;

  return (
    <>
      <Popover open={renaming} onOpenChange={setRenaming}>
        <DropdownMenu>
          <PopoverAnchor asChild>
            <DropdownMenuTrigger asChild>
              <button type="button" className="th-label th-menu" aria-label={`${col.field}, ${typeLabel(col)}: column menu`} onMouseDown={() => { if (s.editing) s.commitEdit(false); }}>
                <span className="name">{col.field}</span>
                {col.isNew && <span className="tag new">new</span>}
                <span className="type">{typeLabel(col)}</span>
                {sorted && (sorted === 'asc' ? <ArrowUp className="sort-ico" aria-label="sorted ascending" /> : <ArrowDown className="sort-ico" aria-label="sorted descending" />)}
                <ChevronDown className="menu-ico" />
              </button>
            </DropdownMenuTrigger>
          </PopoverAnchor>
          <DropdownMenuContent align="start" className="w-56" onCloseAutoFocus={(e) => { if (renaming || deleting) e.preventDefault(); else s.focusGrid(); }}>
            <DropdownMenuItem onSelect={() => s.setSort(sorted === 'asc' ? undefined : { field: col.field, dir: 'asc' })}>
              <ArrowUp /> Sort {asc}{sorted === 'asc' && <span className="ml-auto text-xs text-muted-foreground">on</span>}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => s.setSort(sorted === 'desc' ? undefined : { field: col.field, dir: 'desc' })}>
              <ArrowDown /> Sort {desc}{sorted === 'desc' && <span className="ml-auto text-xs text-muted-foreground">on</span>}
            </DropdownMenuItem>
            {sorted && <DropdownMenuItem onSelect={() => s.setSort(undefined)}>Clear sort</DropdownMenuItem>}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => { setName(col.field); setErr(''); setTimeout(() => setRenaming(true), 0); }}>
              <Pencil /> Rename field…
            </DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger><Type className="size-4 text-muted-foreground" /> Change type</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={typeChoice} onValueChange={(v) => s.setFieldType(j, v as Choice)}>
                  {/* Values are only guessed in fields new since the pull: for a pulled field, a bare header means text. */}
                  {TYPES.filter((t) => t.value !== 'auto' || !col.pulledField).map((t) => <DropdownMenuRadioItem key={t.value} value={t.value}>{t.label}</DropdownMenuRadioItem>)}
                  <DropdownMenuRadioItem value="any">mixed (JSON)</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuItem onSelect={() => { s.hidden.add(col.field); s.emit(); }}>
              <EyeOff /> Hide column
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => setTimeout(() => setDeleting(true), 0)}>
              <Trash2 /> {col.pulledField ? 'Delete field from all documents…' : 'Remove this new field…'}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <PopoverContent align="start" className="w-72" onCloseAutoFocus={() => s.focusGrid()}>
          <form className="flex flex-col gap-2 text-sm" onSubmit={rename}>
            <label htmlFor={`rename-${j}`} className="text-xs text-muted-foreground">Rename <span className="mono">{col.field}</span> to</label>
            <Input id={`rename-${j}`} className="mono" autoFocus autoComplete="off" value={name} onChange={(e) => { setName(e.target.value); setErr(''); }} />
            {err && <p className="rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive">{err}</p>}
            {col.pulledField && (
              <p className="text-xs text-muted-foreground">
                Push will ask before renaming it in Firestore (moving the values to the new name and deleting <span className="mono">{col.pulledField}</span>).
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setRenaming(false)}>Cancel</Button>
              <Button type="submit">Rename</Button>
            </div>
          </form>
        </PopoverContent>
      </Popover>
      <AlertDialog open={deleting} onOpenChange={setDeleting}>
        <AlertDialogContent onCloseAutoFocus={() => s.focusGrid()}>
          <AlertDialogHeader>
            <AlertDialogTitle>{col.pulledField ? `Delete ${col.field} from all documents?` : `Remove the new field ${col.field}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {col.pulledField
                ? `${withField.toLocaleString()} document${withField === 1 ? ' has' : 's have'} this field. Their cells will be cleared, and push will delete the field from them in Firestore. Documents hidden by filters or search are included. You can undo this until you save.`
                : 'It was added since the pull, so nothing in Firestore changes. You can undo this until you save.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => s.deleteField(j)}>
              {col.pulledField ? 'Delete field' : 'Remove field'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
