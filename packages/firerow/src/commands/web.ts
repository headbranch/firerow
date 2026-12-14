// `firerow edit <collections…>`: edit pulled collections in the browser, several at once in one grid.
// `firerow edit <collection>/<id>…`: edit just those documents, leaving the rest of their collections alone.
// (The browser editor is edit's default from a terminal; see chooseEditor in edit.ts.)
import { projectIdOf, type Workspace } from '../config.js';
import { csvPath } from '../paths.js';
import { readCsv } from '../table.js';
import { assertNotEditing } from '../session.js';
import { parsePullArgs, resolveLocal } from '../targets.js';
import { bold, cmd, dim, green, openFile, yellow } from '../ui.js';
import { serveEditor } from '../web/server.js';
import { readSnapshotOf } from '../web/sheet.js';

export interface WebOptions { open?: boolean; app?: string; port?: string }

export async function editWeb(ws: Workspace, args: string[], opts: WebOptions): Promise<void> {
  const named = parsePullArgs(args);
  if (named.docs.size && named.collections.length) throw new Error('Name either collections or documents to edit, not both.');
  const documents = named.docs.size ? named.docs : undefined;
  const targets = documents ? [...documents.keys()].map((c) => c.split('/')) : resolveLocal(ws.root, args);
  if (!targets.length) throw new Error(`Nothing pulled yet. Run ${cmd('firerow pull <collection>')} first.`);
  const names = targets.map((s) => s.join('/'));
  for (const segs of targets) readSnapshotOf(ws.root, segs);
  assertNotEditing(ws.root, names);
  for (const [collection, ids] of documents ?? []) {
    const have = new Set(readCsv(csvPath(ws.root, collection.split('/'))).rows.map((r) => r.id));
    for (const id of ids) {
      if (!have.has(id)) throw new Error(`${collection}/${id} isn't in your local copy. Run ${cmd(`firerow pull ${collection}/${id}`)} first.`);
    }
  }
  const docCount = documents ? [...documents.values()].reduce((n, ids) => n + ids.size, 0) : 0;
  const name = documents ? args.join(' ') : names.length === 1 ? names[0] : args.length ? args.join(' ') : 'every pulled collection';
  // status and push take collections, not documents.
  const target = documents ? ` ${names.join(' ')}` : args.length ? ` ${args.map((a) => (a.includes('*') ? `"${a}"` : a)).join(' ')}` : '';

  let port: number | undefined;
  if (opts.port !== undefined) {
    port = Number(opts.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port must be a number from 1 to 65535, not "${opts.port}".`);
  }
  let projectId: string | undefined;
  try { projectId = projectIdOf(ws); } catch { /* shown in the editor only when known */ }

  const server = await serveEditor({ root: ws.root, collections: targets, label: name, projectId, port, documents });
  const what = documents ? (docCount > 1 ? ` (${docCount} documents)` : '') : names.length > 1 ? ` (${names.length} collections)` : '';
  console.log(`${green('✓')} Editing ${bold(name)}${what} at ${server.url}`);
  console.log(dim('  The link carries a one-time key: only this run of firerow accepts it.'));
  console.log(dim(`  Saving writes the ${names.length > 1 ? 'CSVs' : 'CSV'}; review with ${cmd(`firerow status${target}`)}, then ${cmd(`firerow push${target}`)}.`));
  console.log(dim('  Keep this running while you edit. Press Ctrl+C to stop.'));
  if (opts.open !== false) openFile(server.url, opts.app);

  await new Promise<void>((resolve) => {
    let warned = false;
    const stop = () => {
      if (server.dirty() && !warned) {
        warned = true;
        console.log(yellow('\nThe editor has unsaved edits. Save them in the browser first, or press Ctrl+C again to stop anyway and lose them.'));
        return;
      }
      process.off('SIGINT', stop);
      void server.close().then(resolve);
    };
    process.on('SIGINT', stop);
  });
  console.log(dim('Editor stopped.'));
}
