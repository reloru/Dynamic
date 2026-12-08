import type { JobStatus, Project } from '../../../shared/spec.ts';
import { kv } from './db.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      ...init,
      credentials: 'same-origin',
      headers: { 'x-dynamic': '1', ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
    });
  } catch {
    throw new ApiError(0, 'No connection. Check your network and try again.');
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON error page
  }
  if (!res.ok) {
    const msg = (data as { error?: string } | null)?.error ?? `Request failed (${res.status})`;
    if (res.status === 401) window.dispatchEvent(new Event('dynamic:signed-out'));
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

export const api = {
  session: () => call<{ authed: boolean; configured: boolean }>('/session'),
  login: (code: string) => call<{ ok: true }>('/login', { method: 'POST', body: JSON.stringify({ code }) }),
  logout: () => call<{ ok: true }>('/logout', { method: 'POST' }),
  createJob: (project: Project) => call<JobStatus>('/jobs', { method: 'POST', body: JSON.stringify({ project }) }),
  job: (id: string) => call<JobStatus>(`/jobs/${id}`),
  cancelJob: (id: string) => call<JobStatus>(`/jobs/${id}/cancel`, { method: 'POST' }),
  uploadExists: (assetId: string) =>
    call<{ size: number }>(`/uploads/${assetId}`).then(
      () => true,
      (e) => (e instanceof ApiError && e.status === 404 ? false : Promise.reject(e)),
    ),
};

export function fileUrl(jobId: string, filename: string, download = false): string {
  return `/api/files/${jobId}/${encodeURIComponent(filename)}${download ? '?download=1' : ''}`;
}

// ---------------------------------------------------------------------------
// Resumable chunked uploads. Parts go through the Worker into an R2 multipart upload.
// Progress for each file is saved in IndexedDB, so picking the same file again after the
// app was closed continues where it stopped instead of starting over.

interface UploadSession {
  assetId: string;
  uploadId?: string;
  partSize: number;
  parts: Record<number, string>;
  complete: boolean;
}

export function fingerprint(file: File): string {
  return `${file.name}|${file.size}|${file.lastModified}`;
}

function putPart(url: string, body: Blob, onProgress: (loaded: number) => void, signal?: AbortSignal): Promise<{ partNumber: number; etag: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('x-dynamic', '1');
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText));
        } catch {
          reject(new ApiError(xhr.status, 'Bad response'));
        }
      } else {
        let msg = `Upload failed (${xhr.status})`;
        try {
          msg = JSON.parse(xhr.responseText).error ?? msg;
        } catch {
          // keep default
        }
        reject(new ApiError(xhr.status, msg));
      }
    };
    xhr.onerror = () => reject(new ApiError(0, 'Network error'));
    xhr.onabort = () => reject(new ApiError(-1, 'Cancelled'));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function uploadFile(
  file: File,
  key: string,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
  restarts = 1,
): Promise<string> {
  const storeKey = `upload:${key}`;
  let session = await kv.get<UploadSession>(storeKey);

  if (session?.complete) {
    if (await api.uploadExists(session.assetId).catch(() => false)) {
      onProgress(1);
      return session.assetId;
    }
    session = undefined;
  }
  if (!session || !session.uploadId) {
    const created = await call<{ assetId: string; uploadId: string; partSize: number }>('/uploads', {
      method: 'POST',
      body: JSON.stringify({ name: file.name, size: file.size, type: file.type }),
    });
    session = { assetId: created.assetId, uploadId: created.uploadId, partSize: created.partSize, parts: {}, complete: false };
    await kv.set(storeKey, session);
  }
  const s = session;
  const count = Math.max(1, Math.ceil(file.size / s.partSize));
  const inFlight = new Map<number, number>();
  const report = () => {
    let done = 0;
    for (const n of Object.keys(s.parts)) {
      const i = Number(n) - 1;
      done += Math.min(s.partSize, file.size - i * s.partSize);
    }
    for (const v of inFlight.values()) done += v;
    onProgress(Math.min(1, done / file.size));
  };
  report();

  const todo: number[] = [];
  for (let n = 1; n <= count; n++) if (!s.parts[n]) todo.push(n);

  const worker = async () => {
    while (todo.length) {
      const n = todo.shift()!;
      const start = (n - 1) * s.partSize;
      const blob = file.slice(start, Math.min(file.size, start + s.partSize));
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        try {
          const part = await putPart(
            `/api/uploads/${s.assetId}/${n}?uploadId=${encodeURIComponent(s.uploadId!)}`,
            blob,
            (loaded) => {
              inFlight.set(n, loaded);
              report();
            },
            signal,
          );
          inFlight.delete(n);
          s.parts[n] = part.etag;
          await kv.set(storeKey, s);
          report();
          break;
        } catch (e) {
          inFlight.delete(n);
          if (e instanceof ApiError && (e.status === -1 || e.status === 401 || e.status === 413)) throw e;
          if (e instanceof ApiError && e.status === 409) {
            // The multipart upload no longer exists (expired/aborted): start this file again.
            await kv.del(storeKey);
            throw new ApiError(409, 'restart');
          }
          if (attempt >= 6) throw e;
          await sleep(Math.min(15000, 1000 * 2 ** attempt));
        }
      }
    }
  };

  try {
    await Promise.all([worker(), worker(), worker()]);
  } catch (e) {
    if (e instanceof ApiError && e.message === 'restart') {
      if (restarts > 0) return uploadFile(file, key, onProgress, signal, restarts - 1);
      throw new ApiError(409, 'The server rejected this upload. Try adding the file again.');
    }
    throw e;
  }

  const parts = Object.entries(s.parts)
    .map(([n, etag]) => ({ partNumber: Number(n), etag }))
    .sort((a, b) => a.partNumber - b.partNumber);
  await call(`/uploads/${s.assetId}/complete`, { method: 'POST', body: JSON.stringify({ uploadId: s.uploadId, parts }) });
  s.complete = true;
  delete s.uploadId;
  await kv.set(storeKey, s);
  onProgress(1);
  return s.assetId;
}
