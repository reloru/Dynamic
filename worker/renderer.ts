import { Container, type OutboundHandlerContext, type StopParams } from '@cloudflare/containers';
import { isTerminal, type JobResult, type JobStage, type JobStatus, type Project } from '../shared/spec.ts';
import type { AppEnv } from './http.ts';

interface JobRecord {
  id: string;
  stage: JobStage;
  progress: number;
  message: string;
  createdAt: number;
  updatedAt: number;
  project: Project;
  outputKey?: string;
  uploadId?: string;
  result?: JobResult;
  error?: string;
  log?: string;
  launchAttempts: number;
}

export interface ContainerJobInfo {
  id: string;
  assetIds: string[];
  outputKey?: string;
  uploadId?: string;
}

const QUEUE_TIMEOUT_MS = 30 * 60 * 1000;
const PERSIST_EVERY_MS = 3000;
const BUSY = /maximum number of running container instances|no container instance|capacity/i;

export function inputKey(assetId: string): string {
  return `uploads/${assetId}`;
}

/**
 * One instance per render job (addressed by job id). Holds the job state, starts the
 * container, and is the only thing the container's storage requests can act on.
 */
export class Renderer extends Container<AppEnv> {
  defaultPort = 8080;
  // The container reports progress about once a second; three silent minutes means it is stuck.
  sleepAfter = '3m';
  enableInternet = false;

  private job: JobRecord | null = null;
  private lastPersist = 0;

  private async load(): Promise<JobRecord | null> {
    if (!this.job) this.job = (await this.ctx.storage.get<JobRecord>('job')) ?? null;
    return this.job;
  }

  private async save(patch: Partial<JobRecord>, force = true): Promise<JobRecord | null> {
    const job = await this.load();
    if (!job) return null;
    Object.assign(job, patch, { updatedAt: Date.now() });
    if (force || Date.now() - this.lastPersist > PERSIST_EVERY_MS) {
      this.lastPersist = Date.now();
      await this.ctx.storage.put('job', job);
    }
    return job;
  }

  private status(job: JobRecord): JobStatus {
    return {
      id: job.id,
      stage: job.stage,
      progress: job.progress,
      message: job.message,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      name: job.project.name,
      output: job.project.output,
      ...(job.result ? { result: job.result } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  // ---- called by the Worker ------------------------------------------------

  async createJob(id: string, project: Project): Promise<JobStatus> {
    const existing = await this.load();
    if (existing) return this.status(existing);
    const now = Date.now();
    this.job = {
      id,
      stage: 'queued',
      progress: 0,
      message: 'Waiting for a renderer',
      createdAt: now,
      updatedAt: now,
      project,
      launchAttempts: 0,
    };
    await this.ctx.storage.put('job', this.job);
    await this.schedule(0, 'launch');
    return this.status(this.job);
  }

  async getStatus(): Promise<JobStatus | null> {
    const job = await this.load();
    return job ? this.status(job) : null;
  }

  async cancel(): Promise<JobStatus | null> {
    const job = await this.load();
    if (!job) return null;
    if (!isTerminal(job.stage)) {
      await this.save({ stage: 'cancelled', message: 'Cancelled', progress: 0 });
      await this.shutdown();
    }
    return this.status(job);
  }

  // ---- lifecycle ---------------------------------------------------------------

  async launch(): Promise<void> {
    const job = await this.load();
    if (!job || isTerminal(job.stage) || job.stage !== 'queued') return;
    await this.save({ stage: 'starting', message: 'Starting the renderer', progress: 0, launchAttempts: job.launchAttempts + 1 });
    try {
      await this.startAndWaitForPorts({
        ports: this.defaultPort,
        cancellationOptions: { instanceGetTimeoutMS: 90_000, portReadyTimeoutMS: 120_000 },
      });
      const res = await this.containerFetch('http://container/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jobId: job.id, project: job.project }),
      });
      if (!res.ok) throw new Error(`renderer refused the job: HTTP ${res.status} ${await res.text()}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const fresh = await this.load();
      if (!fresh || isTerminal(fresh.stage)) return;
      const waited = Date.now() - fresh.createdAt;
      if (BUSY.test(message) && waited < QUEUE_TIMEOUT_MS) {
        await this.save({ stage: 'queued', message: 'All renderers are busy — your job is next in line' });
        await this.schedule(20, 'launch');
      } else if (fresh.launchAttempts < 3) {
        await this.save({ stage: 'queued', message: 'Retrying the renderer start' });
        await this.schedule(10, 'launch');
      } else {
        await this.save({ stage: 'error', error: `The renderer could not start: ${message}`, message: 'Failed' });
      }
    }
  }

  async shutdown(): Promise<void> {
    try {
      await this.stop();
    } catch {
      // already stopped
    }
  }

  override async onStop(params: StopParams): Promise<void> {
    const job = await this.load();
    if (job && !isTerminal(job.stage) && job.stage !== 'queued') {
      await this.save({
        stage: 'error',
        message: 'Failed',
        error: `The renderer stopped unexpectedly (exit code ${params.exitCode}). Very large or long projects can run out of memory; try fewer or shorter clips.`,
      });
    }
  }

  override async onActivityExpired(): Promise<void> {
    const job = await this.load();
    if (job && !isTerminal(job.stage)) {
      await this.save({ stage: 'error', message: 'Failed', error: 'The renderer stopped responding.' });
    }
    await this.shutdown();
  }

  override onError(error: unknown): unknown {
    console.error('renderer container error', error);
    return error;
  }

  // ---- called from the container's outbound requests -------------------------

  async containerJob(): Promise<ContainerJobInfo | null> {
    const job = await this.load();
    if (!job || isTerminal(job.stage)) return null;
    return { id: job.id, assetIds: job.project.assets.map((a) => a.id), outputKey: job.outputKey, uploadId: job.uploadId };
  }

  async reportProgress(stage: JobStage, progress: number, message: string): Promise<void> {
    this.renewActivityTimeout();
    const job = await this.load();
    if (!job || isTerminal(job.stage)) return;
    const allowed: JobStage[] = ['downloading', 'probing', 'rendering', 'uploading'];
    if (!allowed.includes(stage)) return;
    await this.save(
      { stage, progress: Math.max(0, Math.min(1, Number(progress) || 0)), message: String(message).slice(0, 200) },
      stage !== job.stage,
    );
  }

  async setUpload(outputKey: string, uploadId: string): Promise<void> {
    this.renewActivityTimeout();
    await this.save({ outputKey, uploadId });
  }

  async finish(result: JobResult): Promise<void> {
    const job = await this.load();
    if (!job || isTerminal(job.stage)) return;
    await this.save({ stage: 'done', progress: 1, message: 'Done', result, uploadId: undefined });
    await this.schedule(1, 'shutdown');
  }

  async failJob(error: string, log: string): Promise<void> {
    const job = await this.load();
    if (!job || isTerminal(job.stage)) return;
    await this.save({ stage: 'error', message: 'Failed', error: String(error).slice(0, 1000), log: String(log).slice(-8000) });
    await this.schedule(1, 'shutdown');
  }
}

// ---------------------------------------------------------------------------
// Storage API for the container, served at http://api.internal. Every request is tied to
// the job of the Durable Object that owns the calling container, so a container can only
// read its own inputs and write its own output.

const PART_LIMIT = 100 * 1024 * 1024;

function safeFilename(name: unknown): string {
  const s = typeof name === 'string' ? name : 'output';
  const cleaned = s.replace(/[^\w.\- ]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
  return cleaned && !cleaned.startsWith('.') ? cleaned : 'output';
}

async function containerApi(req: Request, env: AppEnv, ctx: OutboundHandlerContext): Promise<Response> {
  const stub = env.RENDERER.get(env.RENDERER.idFromString(ctx.containerId));
  const url = new URL(req.url);
  const job = await stub.containerJob();
  if (!job) return new Response('no active job', { status: 410 });
  const path = url.pathname;

  if (req.method === 'GET' && path.startsWith('/input/')) {
    const assetId = decodeURIComponent(path.slice('/input/'.length));
    if (!job.assetIds.includes(assetId)) return new Response('not part of this job', { status: 403 });
    const obj = await env.MEDIA.get(inputKey(assetId));
    if (!obj) return new Response('missing', { status: 404 });
    return new Response(obj.body, { headers: { 'content-length': String(obj.size), 'content-type': 'application/octet-stream' } });
  }

  if (req.method === 'POST' && path === '/progress') {
    const body = (await req.json()) as { stage: JobStage; progress: number; message: string };
    await stub.reportProgress(body.stage, body.progress, body.message);
    return Response.json({ ok: true });
  }

  if (req.method === 'POST' && path === '/output/create') {
    const body = (await req.json()) as { mime?: string; filename?: string };
    const filename = safeFilename(body.filename);
    const key = `outputs/${job.id}/${filename}`;
    const mpu = await env.MEDIA.createMultipartUpload(key, {
      httpMetadata: {
        contentType: typeof body.mime === 'string' ? body.mime : 'application/octet-stream',
        contentDisposition: `inline; filename*=UTF-8''${encodeURIComponent(filename)}`,
      },
    });
    await stub.setUpload(key, mpu.uploadId);
    return Response.json({ uploadId: mpu.uploadId });
  }

  if (req.method === 'PUT' && path === '/output/part') {
    const n = Number(url.searchParams.get('n'));
    const uploadId = url.searchParams.get('uploadId');
    if (!job.outputKey || !job.uploadId || uploadId !== job.uploadId) return new Response('no upload', { status: 409 });
    if (!Number.isInteger(n) || n < 1 || n > 10000) return new Response('bad part', { status: 400 });
    const len = Number(req.headers.get('content-length'));
    if (!len || len > PART_LIMIT || !req.body) return new Response('bad length', { status: 411 });
    const { readable, writable } = new FixedLengthStream(len);
    const pump = req.body.pipeTo(writable);
    const mpu = env.MEDIA.resumeMultipartUpload(job.outputKey, job.uploadId);
    const [part] = await Promise.all([mpu.uploadPart(n, readable), pump]);
    return Response.json({ partNumber: part.partNumber, etag: part.etag });
  }

  if (req.method === 'PUT' && path === '/output/poster') {
    const len = Number(req.headers.get('content-length'));
    if (!len || len > 2 * 1024 * 1024 || !req.body) return new Response('bad length', { status: 411 });
    const { readable, writable } = new FixedLengthStream(len);
    const pump = req.body.pipeTo(writable);
    await Promise.all([env.MEDIA.put(`outputs/${job.id}/poster.jpg`, readable, { httpMetadata: { contentType: 'image/jpeg' } }), pump]);
    return Response.json({ ok: true });
  }

  if (req.method === 'POST' && path === '/output/complete') {
    if (!job.outputKey || !job.uploadId) return new Response('no upload', { status: 409 });
    const body = (await req.json()) as { parts: R2UploadedPart[] };
    const mpu = env.MEDIA.resumeMultipartUpload(job.outputKey, job.uploadId);
    const obj = await mpu.complete(body.parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })));
    return Response.json({ size: obj.size });
  }

  if (req.method === 'POST' && path === '/done') {
    const body = (await req.json()) as { result: JobResult };
    if (!job.outputKey) return new Response('no output', { status: 409 });
    const filename = job.outputKey.slice(job.outputKey.lastIndexOf('/') + 1);
    await stub.finish({ ...body.result, filename });
    return Response.json({ ok: true });
  }

  if (req.method === 'POST' && path === '/fail') {
    const body = (await req.json()) as { error: string; log: string };
    await stub.failJob(body.error, body.log);
    return Response.json({ ok: true });
  }

  return new Response('not found', { status: 404 });
}

// Assigned (not declared as a class field) so the library's static setter registers the handler.
Renderer.outboundByHost = { 'api.internal': containerApi };
