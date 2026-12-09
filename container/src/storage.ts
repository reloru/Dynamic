// Client for the Worker-side storage API. In production the container reaches it at
// http://api.internal, a hostname intercepted by the Worker's outbound handler; tests point
// API_BASE at a local mock.
import { createWriteStream } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { JobResult, JobStage } from '../../shared/spec.ts';

/** Container outbound request bodies are capped at 100 MiB, so parts stay well below that. */
export const PART_SIZE = 64 * 1024 * 1024;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class StorageApi {
  base: string;
  constructor(base: string) {
    this.base = base.replace(/\/$/, '');
  }

  private async retry<T>(what: string, fn: () => Promise<T>, attempts = 5): Promise<T> {
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        return await fn();
      } catch (e) {
        last = e;
        await sleep(Math.min(8000, 500 * 2 ** i));
      }
    }
    throw new Error(`${what} failed: ${last instanceof Error ? last.message : String(last)}`);
  }

  private async json<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(this.base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path} → HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  }

  async download(assetId: string, dest: string, onBytes: (n: number) => void): Promise<number> {
    return this.retry(`Downloading ${assetId}`, async () => {
      const res = await fetch(`${this.base}/input/${encodeURIComponent(assetId)}`);
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      let count = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          count += chunk.length;
          onBytes(chunk.length);
          cb(null, chunk);
        },
      });
      try {
        await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), counter, createWriteStream(dest));
      } catch (e) {
        onBytes(-count);
        throw e;
      }
      const expected = Number(res.headers.get('content-length'));
      if (expected && expected !== count) {
        onBytes(-count);
        throw new Error(`incomplete download (${count} of ${expected} bytes)`);
      }
      return count;
    });
  }

  async upload(file: string, mime: string, filename: string, onBytes: (n: number) => void): Promise<number> {
    const { size } = await stat(file);
    const { uploadId } = await this.retry('Starting upload', () => this.json<{ uploadId: string }>('/output/create', { mime, filename }));
    const count = Math.max(1, Math.ceil(size / PART_SIZE));
    const parts: Array<{ partNumber: number; etag: string }> = new Array(count);
    const fh = await open(file, 'r');
    try {
      let next = 0;
      const worker = async () => {
        while (next < count) {
          const i = next++;
          const start = i * PART_SIZE;
          const len = Math.min(PART_SIZE, size - start);
          const buf = Buffer.alloc(len);
          await fh.read(buf, 0, len, start);
          parts[i] = await this.retry(`Uploading part ${i + 1}/${count}`, async () => {
            const res = await fetch(`${this.base}/output/part?uploadId=${encodeURIComponent(uploadId)}&n=${i + 1}`, {
              method: 'PUT',
              headers: { 'content-type': 'application/octet-stream' },
              body: buf,
            });
            if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
            return (await res.json()) as { partNumber: number; etag: string };
          });
          onBytes(len);
        }
      };
      await Promise.all([worker(), worker()]);
    } finally {
      await fh.close();
    }
    await this.retry('Finishing upload', () => this.json('/output/complete', { uploadId, parts }));
    return size;
  }

  async progress(stage: JobStage, progress: number, message: string): Promise<void> {
    try {
      await this.json('/progress', { stage, progress, message });
    } catch {
      // Progress is best-effort; the next report or the final result carries the state.
    }
  }

  /** Stores a small still frame next to the output, shown before the video is played. */
  async uploadPoster(file: string): Promise<void> {
    const body = await readFile(file);
    await this.retry('Saving the preview frame', async () => {
      const res = await fetch(`${this.base}/output/poster`, { method: 'PUT', headers: { 'content-type': 'image/jpeg' }, body });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    }, 3);
  }

  async done(result: JobResult): Promise<void> {
    await this.retry('Reporting result', () => this.json('/done', { result }));
  }

  async fail(error: string, log: string): Promise<void> {
    await this.retry('Reporting failure', () => this.json('/fail', { error, log: log.slice(-8000) }), 3);
  }
}
