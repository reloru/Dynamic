import { ContainerProxy } from '@cloudflare/containers';
import { LIMITS, SpecError, validateProject } from '../shared/spec.ts';
import { isAuthed, login, logout } from './auth.ts';
import { HttpError, ID_RE, errorResponse, json, randomId, readJson, type AppEnv } from './http.ts';
import { Renderer, inputKey } from './renderer.ts';

export { ContainerProxy, Renderer };

/** Upload part size. Requests to a workers.dev Worker are capped at 100 MB, and R2 needs equal parts. */
const PART_SIZE = 32 * 1024 * 1024;
const MAX_FILE = LIMITS.totalInputBytes;

async function createUpload(req: Request, env: AppEnv): Promise<Response> {
  const body = await readJson<{ name?: unknown; size?: unknown; type?: unknown }>(req, 8192);
  const size = Number(body.size);
  if (!Number.isFinite(size) || size <= 0) throw new HttpError(400, 'File size is missing');
  if (size > MAX_FILE) throw new HttpError(413, 'Files can be up to 7 GB.');
  const name = typeof body.name === 'string' ? body.name.slice(0, 200) : 'file';
  const type = typeof body.type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(body.type) ? body.type : 'application/octet-stream';
  const assetId = randomId();
  const mpu = await env.MEDIA.createMultipartUpload(inputKey(assetId), {
    httpMetadata: { contentType: type },
    customMetadata: { name: encodeURIComponent(name), size: String(size) },
  });
  return json({ assetId, uploadId: mpu.uploadId, partSize: PART_SIZE });
}

async function uploadPart(req: Request, env: AppEnv, assetId: string, part: number, url: URL): Promise<Response> {
  const uploadId = url.searchParams.get('uploadId');
  if (!uploadId) throw new HttpError(400, 'uploadId is required');
  if (!Number.isInteger(part) || part < 1 || part > 10000) throw new HttpError(400, 'Bad part number');
  const len = Number(req.headers.get('content-length'));
  if (!len || len > PART_SIZE || !req.body) throw new HttpError(411, `Each part must be at most ${PART_SIZE} bytes`);
  const mpu = env.MEDIA.resumeMultipartUpload(inputKey(assetId), uploadId);
  try {
    const uploaded = await mpu.uploadPart(part, req.body);
    return json({ partNumber: uploaded.partNumber, etag: uploaded.etag });
  } catch (e) {
    throw new HttpError(409, `Upload part rejected: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function completeUpload(req: Request, env: AppEnv, assetId: string): Promise<Response> {
  const body = await readJson<{ uploadId?: string; parts?: R2UploadedPart[] }>(req, 2 * 1024 * 1024);
  if (!body.uploadId || !Array.isArray(body.parts) || !body.parts.length) throw new HttpError(400, 'uploadId and parts are required');
  const mpu = env.MEDIA.resumeMultipartUpload(inputKey(assetId), body.uploadId);
  try {
    const obj = await mpu.complete(body.parts.map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag) })));
    return json({ assetId, size: obj.size });
  } catch (e) {
    throw new HttpError(409, `Could not finish the upload: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function abortUpload(env: AppEnv, assetId: string, url: URL): Promise<Response> {
  const uploadId = url.searchParams.get('uploadId');
  if (uploadId) {
    await env.MEDIA.resumeMultipartUpload(inputKey(assetId), uploadId).abort().catch(() => {});
  } else {
    await env.MEDIA.delete(inputKey(assetId));
  }
  return json({ ok: true });
}

async function createJob(req: Request, env: AppEnv): Promise<Response> {
  const body = await readJson<{ project?: unknown }>(req);
  let project;
  try {
    project = validateProject(body.project);
  } catch (e) {
    if (e instanceof SpecError) throw new HttpError(400, e.message);
    throw e;
  }
  let total = 0;
  for (const asset of project.assets) {
    const head = await env.MEDIA.head(inputKey(asset.id));
    if (!head) throw new HttpError(410, `“${asset.name}” is no longer on the server (uploads are kept for 3 days). Add it again.`);
    asset.size = head.size;
    total += head.size;
  }
  if (total > LIMITS.totalInputBytes) throw new HttpError(413, 'The files in this project add up to more than 7 GB. Split it into smaller renders.');
  const jobId = randomId();
  const status = await env.RENDERER.getByName(jobId).createJob(jobId, project);
  return json(status, { status: 201 });
}

async function serveFile(req: Request, env: AppEnv, jobId: string, filename: string, url: URL): Promise<Response> {
  return serveObject(req, env, `outputs/${jobId}/${filename}`, filename, url);
}

async function serveObject(req: Request, env: AppEnv, key: string, filename: string, url: URL): Promise<Response> {
  // no-store: Safari's cache keeps partial (Range) copies of media, which later broke full downloads.
  const headers = new Headers({ 'accept-ranges': 'bytes', 'cache-control': 'no-store' });
  const disposition = (obj: R2Object) => {
    const kind = url.searchParams.has('download') ? 'attachment' : 'inline';
    obj.writeHttpMetadata(headers);
    headers.set('etag', obj.httpEtag);
    headers.set('content-disposition', `${kind}; filename*=UTF-8''${encodeURIComponent(filename)}`);
  };
  if (req.method === 'HEAD') {
    const obj = await env.MEDIA.head(key);
    if (!obj) return errorResponse(404, 'This file has expired or does not exist.');
    disposition(obj);
    headers.set('content-length', String(obj.size));
    return new Response(null, { headers });
  }
  // Conditional headers are deliberately ignored: a 304 to a Range request leaves media players stuck.
  const obj = await env.MEDIA.get(key, { range: req.headers });
  if (!obj) return errorResponse(404, 'This file has expired or does not exist.');
  disposition(obj);
  const range = obj.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (range && req.headers.has('range')) {
    let start = range.offset ?? 0;
    let length = range.length ?? obj.size - start;
    if (range.suffix !== undefined) {
      length = Math.min(range.suffix, obj.size);
      start = obj.size - length;
    }
    headers.set('content-range', `bytes ${start}-${start + length - 1}/${obj.size}`);
    headers.set('content-length', String(length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set('content-length', String(obj.size));
  return new Response(obj.body, { headers });
}

async function route(req: Request, env: AppEnv, url: URL): Promise<Response> {
  const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"
  const [section, id, sub] = parts;
  const method = req.method;

  if (section === 'health') {
    return json({ ok: true, sha: env.BUILD_SHA, configured: !!env.ACCESS_CODE });
  }
  if (section === 'session' && method === 'GET') {
    return json({ authed: await isAuthed(req, env), configured: !!env.ACCESS_CODE });
  }
  if (section === 'login' && method === 'POST') return login(req, env);
  if (section === 'logout' && method === 'POST') return logout();

  if (!env.ACCESS_CODE) throw new HttpError(503, 'This app has no access code configured yet.');
  if (!(await isAuthed(req, env))) throw new HttpError(401, 'Sign in first.');
  // Cross-site requests can't set custom headers without a CORS preflight, which this API never grants.
  if (method !== 'GET' && method !== 'HEAD' && req.headers.get('x-dynamic') !== '1') throw new HttpError(403, 'Missing request header');

  if (section === 'uploads') {
    if (!id && method === 'POST') return createUpload(req, env);
    if (!id || !ID_RE.test(id)) throw new HttpError(404, 'Unknown upload');
    if (method === 'PUT' && sub) return uploadPart(req, env, id, Number(sub), url);
    if (method === 'POST' && sub === 'complete') return completeUpload(req, env, id);
    if (method === 'DELETE') return abortUpload(env, id, url);
    if ((method === 'GET' || method === 'HEAD') && sub === 'file' && parts.length === 3) {
      return serveObject(req, env, inputKey(id), 'upload', url);
    }
    if ((method === 'GET' || method === 'HEAD') && !sub) {
      const head = await env.MEDIA.head(inputKey(id));
      if (!head) throw new HttpError(404, 'Upload not found');
      return json({ assetId: id, size: head.size });
    }
  }

  if (section === 'jobs') {
    if (!id && method === 'POST') return createJob(req, env);
    if (!id || !ID_RE.test(id)) throw new HttpError(404, 'Unknown job');
    const stub = env.RENDERER.getByName(id);
    if (method === 'GET' && !sub) {
      const status = await stub.getStatus();
      if (!status) throw new HttpError(404, 'Unknown job');
      return json(status);
    }
    if (method === 'POST' && sub === 'cancel') {
      const status = await stub.cancel();
      if (!status) throw new HttpError(404, 'Unknown job');
      return json(status);
    }
  }

  if (section === 'files' && (method === 'GET' || method === 'HEAD') && id && sub) {
    if (!ID_RE.test(id) || parts.length !== 3) throw new HttpError(404, 'Not found');
    const filename = decodeURIComponent(sub);
    if (filename.includes('/') || filename.startsWith('.')) throw new HttpError(404, 'Not found');
    return serveFile(req, env, id, filename, url);
  }

  throw new HttpError(404, 'Not found');
}

export default {
  async fetch(req, env, ctx): Promise<Response> {
    void ctx;
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    try {
      return await route(req, env as AppEnv, url);
    } catch (e) {
      if (e instanceof HttpError) return errorResponse(e.status, e.message);
      console.error('api error', url.pathname, e);
      return errorResponse(500, e instanceof Error ? e.message : 'Something went wrong');
    }
  },
} satisfies ExportedHandler<AppEnv>;
