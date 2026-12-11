import http from 'node:http';
import { killAll } from './ffmpeg.ts';
import { runJob, type JobRequest } from './job.ts';
import { StorageApi } from './storage.ts';

const PORT = Number(process.env.PORT ?? 8080);
const API_BASE = process.env.API_BASE ?? 'http://api.internal';
const WORK_ROOT = process.env.WORK_ROOT ?? '/work';

const api = new StorageApi(API_BASE);
let current: { jobId: string; controller: AbortController; done: boolean } | null = null;

function log(msg: string) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function readBody(req: http.IncomingMessage, limit = 4 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://container');
    if (req.method === 'POST' && url.pathname === '/run') {
      const job = JSON.parse(await readBody(req)) as JobRequest;
      if (!job?.jobId || !job.project) return send(res, 400, { error: 'jobId and project are required' });
      if (current && !current.done) {
        return send(res, current.jobId === job.jobId ? 200 : 409, { running: current.jobId });
      }
      const controller = new AbortController();
      const entry = { jobId: job.jobId, controller, done: false };
      current = entry;
      log(`job ${job.jobId}: ${job.project.output}, ${job.project.clips.length} clip(s)`);
      runJob(job, api, { workRoot: WORK_ROOT, signal: controller.signal, log })
        .then((r) => log(`job ${job.jobId}: ${r ? 'done' : 'failed'}`))
        .finally(() => {
          entry.done = true;
        });
      return send(res, 202, { accepted: job.jobId });
    }
    if (req.method === 'POST' && url.pathname === '/cancel') {
      current?.controller.abort();
      return send(res, 200, { cancelled: current?.jobId ?? null });
    }
    if (url.pathname === '/status') {
      return send(res, 200, { jobId: current?.jobId ?? null, running: !!current && !current.done });
    }
    send(res, 200, { ok: true });
  } catch (e) {
    log(`request failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    send(res, 500, { error: e instanceof Error ? e.message : 'internal error' });
  }
});

server.listen(PORT, () => log(`renderer listening on ${PORT}, api ${API_BASE}`));

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    log(`${sig} received, stopping`);
    current?.controller.abort();
    killAll();
    server.close();
    setTimeout(() => process.exit(0), 500).unref();
  });
}
