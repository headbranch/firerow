// `firerow edit <collection> --web`: edit one pulled collection in the browser.
import { projectIdOf, type Workspace } from '../config.js';
import { assertNotEditing } from '../session.js';
import { parsePullArgs, resolveLocal } from '../targets.js';
import { bold, cmd, dim, green, openFile, yellow } from '../ui.js';
import { serveEditor } from '../web/server.js';
import { readSnapshotOf } from '../web/sheet.js';

export interface WebOptions { open?: boolean; app?: string; port?: string }

export async function editWeb(ws: Workspace, args: string[], opts: WebOptions): Promise<void> {
  if (parsePullArgs(args).docs.size) {
    throw new Error('The web editor opens whole collections: name a collection, not a document.');
  }
  const targets = resolveLocal(ws.root, args);
  if (!targets.length) throw new Error(`Nothing pulled yet. Run ${cmd('firerow pull <collection>')} first.`);
  if (targets.length > 1) {
    const names = targets.map((s) => s.join('/'));
    throw new Error(`The web editor opens one collection at a time. Name one:\n  ${names.slice(0, 10).map((n) => cmd(`firerow edit ${n} --web`)).join('\n  ')}`
      + (names.length > 10 ? `\n  …and ${names.length - 10} more` : ''));
  }
  const segs = targets[0];
  const name = segs.join('/');
  readSnapshotOf(ws.root, segs);
  assertNotEditing(ws.root, [name]);

  let port: number | undefined;
  if (opts.port !== undefined) {
    port = Number(opts.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port must be a number from 1 to 65535, not "${opts.port}".`);
  }
  let projectId: string | undefined;
  try { projectId = projectIdOf(ws); } catch { /* shown in the editor only when known */ }

  const server = await serveEditor({ root: ws.root, segs, projectId, port });
  console.log(`${green('✓')} Editing ${bold(name)} at ${server.url}`);
  console.log(dim('  The link carries a one-time key: only this run of firerow accepts it.'));
  console.log(dim(`  Saving writes the CSV; review with ${cmd(`firerow status ${name}`)}, then ${cmd(`firerow push ${name}`)}.`));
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
