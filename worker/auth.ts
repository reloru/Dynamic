import { HttpError, json, readJson, type AppEnv } from './http.ts';

const COOKIE = 'dyn_session';
const encoder = new TextEncoder();

/** Codes are compared ignoring case, spaces and dashes so they are easy to type on a phone. */
export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function b64url(buf: ArrayBuffer): string {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The session cookie value is an HMAC keyed by the access code, so changing the code signs everyone out. */
async function sessionToken(code: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(normalizeCode(code)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, encoder.encode('dynamic-session-v1')));
}

function equal(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  if (x.byteLength !== y.byteLength) return false;
  return crypto.subtle.timingSafeEqual(x, y);
}

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

export async function isAuthed(req: Request, env: AppEnv): Promise<boolean> {
  if (!env.ACCESS_CODE) return false;
  const cookie = readCookie(req, COOKIE);
  return !!cookie && equal(cookie, await sessionToken(env.ACCESS_CODE));
}

function cookieHeader(value: string, maxAge: number): string {
  return `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export async function login(req: Request, env: AppEnv): Promise<Response> {
  if (!env.ACCESS_CODE) throw new HttpError(503, 'This app has no access code configured yet.');
  const ip = req.headers.get('cf-connecting-ip') ?? 'unknown';
  const { success } = await env.LOGIN_LIMITER.limit({ key: ip });
  if (!success) throw new HttpError(429, 'Too many attempts. Wait a minute and try again.');
  const body = await readJson<{ code?: unknown }>(req, 4096);
  const code = typeof body.code === 'string' ? body.code : '';
  if (!code || !equal(normalizeCode(code), normalizeCode(env.ACCESS_CODE))) {
    throw new HttpError(401, 'That code is not right.');
  }
  return json({ ok: true }, { headers: { 'set-cookie': cookieHeader(await sessionToken(env.ACCESS_CODE), 400 * 24 * 3600) } });
}

export function logout(): Response {
  return json({ ok: true }, { headers: { 'set-cookie': cookieHeader('', 0) } });
}
