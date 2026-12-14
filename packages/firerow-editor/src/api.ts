// Calls to the firerow process that served this page.
import type { CheckResult, SavePatch, SaveRequest, SaveResult, Sheet, SheetEdit, SheetPatch } from './protocol.js';

/** The token comes in the URL fragment; keep it for reloads, and take it out of the address bar. */
function takeToken(): string {
  const m = /[#&]t=([\w-]+)/.exec(location.hash);
  if (m) {
    sessionStorage.setItem('firerow-token', m[1]);
    history.replaceState(null, '', location.pathname);
    return m[1];
  }
  return sessionStorage.getItem('firerow-token') ?? '';
}
const token = takeToken();

export class ApiError extends Error {
  constructor(message: string, public status: number, public body: Record<string, unknown> = {}) { super(message); }
}

/** firerow isn't running anymore (or never answered). */
export class Offline extends Error {}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: { 'X-Firerow-Token': token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Offline('firerow isn\'t running anymore.');
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new ApiError(String(json.error ?? `Request failed (${res.status}).`), res.status, json);
  return json as T;
}

export const api = {
  hasToken: () => token !== '',
  sheet: () => call<Sheet>('GET', '/api/sheet'),
  hash: () => call<{ hash: string }>('GET', '/api/hash'),
  check: (edit: SheetEdit | SheetPatch) => call<CheckResult>('POST', '/api/check', edit),
  save: (req: SaveRequest | SavePatch) => call<SaveResult>('POST', '/api/save', req),
  dirty: (dirty: boolean) => call<object>('POST', '/api/dirty', { dirty }),
};
