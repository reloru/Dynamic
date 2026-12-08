export interface AppEnv extends Env {
  /** Secret set with `wrangler secret put ACCESS_CODE`. The API refuses everything while it is unset. */
  ACCESS_CODE?: string;
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.set('cache-control', 'no-store');
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function errorResponse(status: number, message: string): Response {
  return json({ error: message }, { status });
}

export async function readJson<T = Record<string, unknown>>(req: Request, limit = 1024 * 1024): Promise<T> {
  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > limit) throw new HttpError(413, 'Request too large');
  const text = await req.text();
  if (text.length > limit) throw new HttpError(413, 'Request too large');
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** URL-safe random id (default 22 chars ≈ 131 bits). */
export function randomId(length = 22): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

export const ID_RE = /^[A-Za-z0-9]{22}$/;
