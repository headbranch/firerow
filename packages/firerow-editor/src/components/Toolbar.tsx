import { Columns3, Redo2, Search, Undo2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { typeLabel, useEditor } from '@/store';

export function Toolbar() {
  const s = useEditor();
  const cols = s.model.cols;
  const hiddenCount = cols.filter((c) => s.hidden.has(c.field)).length;

  return (
    <div className="flex flex-none flex-wrap items-center gap-2">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="search"
          className="w-64 bg-background pl-8"
          placeholder={`Search ${s.model.paths ? 'paths' : 'ids'} and values`}
          aria-label={`Search ${s.model.paths ? 'paths' : 'ids'} and values`}
          value={s.q}
          onChange={(e) => { s.q = e.target.value; s.emit(); }}
        />
      </div>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" className="bg-background">
            <Columns3 /> Columns
            <span className="text-muted-foreground">{hiddenCount ? `${cols.length - hiddenCount}/${cols.length}` : cols.length}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-[min(420px,60vh)] w-64 overflow-y-auto">
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Show columns</DropdownMenuLabel>
          {cols.map((c) => (
            <DropdownMenuCheckboxItem
              key={c.field}
              checked={!s.hidden.has(c.field)}
              onSelect={(e) => e.preventDefault()}
              onCheckedChange={(on) => { if (on) s.hidden.delete(c.field); else s.hidden.add(c.field); s.emit(); }}
            >
              <span className="mono flex-1 truncate">{c.field}</span>
              <span className="text-xs text-muted-foreground">{typeLabel(c)}</span>
            </DropdownMenuCheckboxItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={!hiddenCount} onSelect={(e) => { e.preventDefault(); s.hidden.clear(); s.emit(); }}>Show all</DropdownMenuItem>
          <p className="px-2 py-1.5 text-xs text-muted-foreground">Hiding a column only hides it here: the CSV and push keep it.</p>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* A switch, in a box that looks like the toolbar's buttons; clicking anywhere on it toggles it. */}
      <label className="flex h-9 cursor-pointer items-center gap-2 rounded-md border bg-background px-3 text-sm font-medium whitespace-nowrap shadow-xs transition-all select-none hover:bg-accent">
        <Switch checked={s.onlyChanged} onCheckedChange={(on) => { s.onlyChanged = on; s.emit(); }} />
        Changed rows only
      </label>

      <span className="flex-1" />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="outline" size="icon" className="bg-background" aria-label="Undo" disabled={!s.model.canUndo} onClick={() => s.undo(false)}><Undo2 /></Button>
        </TooltipTrigger>
        <TooltipContent>Undo (Ctrl+Z)</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="outline" size="icon" className="bg-background" aria-label="Redo" disabled={!s.model.canRedo} onClick={() => s.undo(true)}><Redo2 /></Button>
        </TooltipTrigger>
        <TooltipContent>Redo (Ctrl+Y)</TooltipContent>
      </Tooltip>
    </div>
  );
}
