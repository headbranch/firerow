// A local HTTP server for the browser editor. It listens on 127.0.0.1 only, and every
// API call needs the random token from the URL firerow opens, so other sites and other
// users of the machine can't read or change the CSV through it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { csvPath, snapshotPath } from '../paths.js';
import { assertNotEditing } from '../session.js';
import { writeCsv } from '../table.js';
import { MultiSheet, SaveRefused } from './multi.js';
import type { CheckResult, SaveRequest, SaveResult, Sheet, SheetEdit } from './protocol.js';
import { asEdit, BadRequest, BaseSheet, checkEdit, editToCsv, expandPatch, fileHash, hashBytes, isPatch, loadSheet, readSnapshotOf, type Reuse } from './sheet.js';
import type { Snapshot } from '../snapshot.js';

export interface EditorServer {
  url: string;
  /** The browser says it has edits that aren't saved yet. */
  dirty(): boolean;
  close(): Promise<void>;
}

export interface ServeOptions {
  root: string;
  /** One collection to edit… */
  segs?: string[];
  /** …or several at once, in one grid. */
  collections?: string[][];
  /** With several collections: what was asked for, shown as the title. */
  label?: string;
  /** Only these documents of the collections, by collection path. */
  documents?: Map<string, Set<string>>;
  projectId?: string;
  port?: number;
  /** The editor's files; found next to firerow by default. */
  assets?: string;
}

const MAX_BODY = 256 * 1024 * 1024;
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

/** Where the editor's built files are: next to the CLI in the repo, or shipped inside the npm package. */
export function editorDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url)); // dist/src/web
  // The repo's own build comes first, so a copy left by `npm pack` never shadows fresh changes.
  const candidates = [path.join(here, '../../../../firerow-editor/dist'), path.join(here, '../../../editor')];
  const found = candidates.find((d) => fs.existsSync(path.join(d, 'index.html')));
  if (!found) throw new Error('The editor\'s files are missing. In the firerow repo, run "npm run build" first.');
  return found;
}

export async function serveEditor(opts: ServeOptions): Promise<EditorServer> {
  // Read the page's files once: rebuilding the editor while this runs mustn't hand the browser a
  // page that talks to the server in a way this (older) server doesn't understand.
  const assets = loadAssets(opts.assets ?? editorDir());
  const token = crypto.randomBytes(24).toString('base64url');
  const source = sourceOf(opts);
  let dirty = false;
  let port = 0;

  // Sheets served to the editor, by hash, so it can send its edits as patches.
  const bases = new Map<string, BaseSheet>();

  /** A request's sheet: whole, or a patch on a sheet the editor loaded. Undefined if that sheet is gone. */
  function sheetOf<T extends SheetEdit>(body: unknown): { edit: T; reuse?: Reuse } | undefined {
    if (!isPatch(body)) return { edit: asEdit<T>(body) };
    const base = bases.get(body.base);
    if (!base) return undefined;
    const { edit, reuse } = expandPatch(base, body);
    return { edit: Object.assign(edit, 'hash' in body ? { hash: (body as { hash: unknown }).hash } : {}) as unknown as T, reuse };
  }
  const stale = (res: http.ServerResponse) => send(res, 409, { error: 'The editor\'s copy of the sheet is out of date.', stale: true });

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: Error) => send(res, e instanceof BadRequest ? 400 : 500, { error: e.message.replace(/\x1b\[[0-9;]*m/g, '') }));
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // DNS rebinding: a page on another site that resolves its name to 127.0.0.1 still sends its own Host.
    const host = req.headers.host ?? '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, { error: 'Wrong host.' });
    const url = new URL(req.url ?? '/', `http://${host}`);

    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed.' });
      return serveAsset(res, assets, url.pathname);
    }

    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${host}`) return send(res, 403, { error: 'Wrong origin.' });
    const given = Buffer.from(String(req.headers['x-firerow-token'] ?? ''));
    const expected = Buffer.from(token);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      return send(res, 401, { error: 'This editor page is from an earlier run of firerow. Use the link firerow printed.' });
    }

    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case 'GET /api/sheet': {
        const sheet = source.load();
        bases.delete(sheet.hash);
        bases.set(sheet.hash, BaseSheet.of(sheet));
        while (bases.size > 3) bases.delete(bases.keys().next().value!);
        return send(res, 200, sheet);
      }
      case 'GET /api/hash':
        return send(res, 200, { hash: source.hash() });
      case 'POST /api/check': {
        const got = sheetOf<SheetEdit>(await readJson(req));
        if (!got) return stale(res);
        return send(res, 200, source.check(got.edit, got.reuse));
      }
      case 'POST /api/save': {
        const got = sheetOf<SaveRequest>(await readJson(req));
        if (!got) return stale(res);
        const body = got.edit;
        if (typeof body.hash !== 'string') throw new BadRequest('The save has no file hash.');
        try {
          assertNotEditing(opts.root, source.names);
        } catch (e) {
          return send(res, 409, { error: (e as Error).message.replace(/\x1b\[[0-9;]*m/g, '') });
        }
        const now = source.hash();
        if (now !== body.hash) return send(res, 409, { error: source.changedMessage, hash: now });
        try {
          return send(res, 200, source.save(body));
        } catch (e) {
          if (e instanceof SaveRefused) return send(res, 422, { error: e.message });
          throw e;
        }
      }
      case 'POST /api/dirty': {
        dirty = (await readJson<{ dirty?: unknown }>(req))?.dirty === true;
        return send(res, 200, {});
      }
      default:
        return send(res, 404, { error: `No such API: ${route}` });
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
  });
  port = (server.address() as { port: number }).port;

  return {
    // The token is in the fragment, which browsers never send to the server or put in logs.
    url: `http://127.0.0.1:${port}/#t=${token}`,
    dirty: () => dirty,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

/** What the editor edits: one collection's CSV, or several collections' CSVs in one grid. */
interface Source {
  /** The collections, for refusing saves while they're open in an edit sheet. */
  names: string[];
  load(): Sheet;
  /** Changes whenever a CSV does. */
  hash(): string;
  check(edit: SheetEdit, reuse?: Reuse): CheckResult;
  save(edit: SheetEdit): SaveResult;
  changedMessage: string;
}

function sourceOf(opts: ServeOptions): Source {
  const collections = opts.collections ?? (opts.segs ? [opts.segs] : []);
  if (!collections.length) throw new Error('No collection to edit.');
  if (collections.length > 1 || opts.documents) {
    const multi = new MultiSheet(opts.root, collections, opts.label ?? collections.map((s) => s.join('/')).join(', '), opts.projectId, opts.documents);
    return {
      names: multi.names,
      load: () => multi.load(),
      hash: () => multi.hash(),
      check: (edit, reuse) => multi.check(edit, reuse),
      save: (edit) => multi.save(edit),
      changedMessage: 'One of the CSVs was changed by another program since the editor loaded them.',
    };
  }

  const segs = collections[0];
  const name = segs.join('/');
  const file = csvPath(opts.root, segs);
  // The snapshot, read again only when its file changes.
  const snapFile = snapshotPath(opts.root, segs);
  let snapCache: { stamp: string; snap: Snapshot } | undefined;
  const snapshot = (): Snapshot => {
    const st = fs.statSync(snapFile, { throwIfNoEntry: false });
    const stamp = st ? `${st.mtimeMs}:${st.size}` : '';
    if (!snapCache || snapCache.stamp !== stamp) snapCache = { stamp, snap: readSnapshotOf(opts.root, segs) };
    return snapCache.snap;
  };
  return {
    names: [name],
    load: () => loadSheet(opts.root, segs, opts.projectId),
    hash: () => fileHash(file),
    check: (edit, reuse) => checkEdit(snapshot(), edit, reuse),
    save: (edit) => {
      const text = editToCsv(edit);
      writeCsv(file, text);
      return { hash: hashBytes(Buffer.from(text)), files: [path.relative(opts.root, file).split(path.sep).join('/')] };
    },
    changedMessage: `${name}'s CSV was changed by another program since the editor loaded it.`,
  };
}

/** The editor's files by served path ("index.html", "assets/index-abc.js"), only of the types we serve. */
function loadAssets(dir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !TYPES[path.extname(entry.name)]) continue;
    const full = path.join(entry.parentPath, entry.name);
    files.set(path.relative(dir, full).split(path.sep).join('/'), fs.readFileSync(full));
  }
  return files;
}

function serveAsset(res: http.ServerResponse, files: Map<string, Buffer>, pathname: string): void {
  let rel: string;
  try { rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, ''); } catch { rel = ''; }
  const body = files.get(rel);
  if (!body) return send(res, 404, { error: 'Not found.' });
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': TYPES[path.extname(rel)],
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function send(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson<T>(req: http.IncomingMessage): Promise<T> {
  // Requiring JSON also means a plain form on another site can't post here.
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw new BadRequest('Expected JSON.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new BadRequest('Request too large.');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
  } catch {
    throw new BadRequest('That is not valid JSON.');
  }
}
