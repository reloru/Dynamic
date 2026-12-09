import { execFile } from 'node:child_process';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { JobResult, JobStage, Project } from '../../shared/spec.ts';
import { FfmpegError, runFfmpeg } from './ffmpeg.ts';
import { fmtTime, plan, PlanError } from './plan.ts';
import { probe, type MediaInfo } from './probe.ts';
import type { StorageApi } from './storage.ts';

export type JobApi = Pick<StorageApi, 'download' | 'upload' | 'uploadPoster' | 'progress' | 'done' | 'fail'>;

const exec = promisify(execFile);

export interface JobRequest {
  jobId: string;
  project: Project;
}

export interface JobOptions {
  workRoot: string;
  signal?: AbortSignal;
  log?: (msg: string) => void;
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 100 * 1024 * 1024 ? 1 : 0)} MB`;

function extOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(name);
  return m ? `.${m[1].toLowerCase()}` : '';
}

/** Throttled progress reporter: at most one report per second, plus every stage change. */
function reporter(api: JobApi) {
  let lastStage: JobStage | null = null;
  let lastAt = 0;
  let pending: Promise<void> = Promise.resolve();
  return (stage: JobStage, progress: number, message: string, force = false) => {
    const now = Date.now();
    if (!force && stage === lastStage && now - lastAt < 1000) return;
    lastStage = stage;
    lastAt = now;
    pending = pending.then(() => api.progress(stage, Math.max(0, Math.min(1, progress)), message));
  };
}

async function heifToPng(path: string): Promise<string | null> {
  const out = `${path}.png`;
  for (const tool of ['heif-dec', 'heif-convert']) {
    try {
      await exec(tool, [path, out]);
      return out;
    } catch {
      // try the next tool name
    }
  }
  return null;
}

async function probeAsset(path: string, kind: string, name: string): Promise<MediaInfo> {
  try {
    const info = await probe(path);
    if (kind === 'image' && !info.video) throw new Error('no picture');
    if (kind !== 'image' && !info.video && !info.audio) throw new Error('no streams');
    return info;
  } catch (e) {
    if (kind === 'image') {
      const png = await heifToPng(path);
      if (png) return probe(png);
    }
    throw new PlanError(`Couldn't read “${name}”. It may be damaged or in an unsupported format.`);
  }
}

export async function runJob(req: JobRequest, api: JobApi, opts: JobOptions): Promise<JobResult | null> {
  const log = opts.log ?? (() => {});
  const report = reporter(api);
  const workDir = `${opts.workRoot}/${req.jobId}`;
  const { project } = req;
  try {
    await rm(workDir, { recursive: true, force: true });
    await mkdir(`${workDir}/in`, { recursive: true });

    // 1. Fetch inputs from R2.
    const total = project.assets.reduce((t, a) => t + a.size, 0) || 1;
    let done = 0;
    const paths = new Map<string, string>();
    report('downloading', 0, 'Fetching your files', true);
    for (const asset of project.assets) {
      const dest = `${workDir}/in/${asset.id}${extOf(asset.name)}`;
      await api.download(asset.id, dest, (n) => {
        done += n;
        report('downloading', done / total, `Fetching your files · ${mb(done)} of ${mb(total)}`);
      });
      paths.set(asset.id, dest);
      opts.signal?.throwIfAborted();
    }

    // 2. Inspect them.
    report('probing', 0, 'Inspecting files', true);
    const media = new Map<string, MediaInfo>();
    let i = 0;
    for (const asset of project.assets) {
      media.set(asset.id, await probeAsset(paths.get(asset.id)!, asset.kind, asset.name));
      report('probing', ++i / project.assets.length, 'Inspecting files');
    }

    // 3. Plan and encode.
    const p = plan({ project, media, workDir });
    for (const f of p.files) await writeFile(f.path, f.content);
    log(`plan: ${p.summary}\nffmpeg ${p.args.map((a) => (/[\s;'[\]]/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
    const started = Date.now();
    report('rendering', 0, p.lossless ? 'Joining without re-encoding' : 'Rendering', true);
    await runFfmpeg(
      p.args,
      (t) => {
        const frac = p.duration > 0 ? t / p.duration : 0;
        const elapsed = (Date.now() - started) / 1000;
        let msg = `${p.lossless ? 'Joining' : 'Rendering'} · ${fmtTime(Math.min(t, p.duration))} of ${fmtTime(p.duration)}`;
        if (frac > 0.03 && elapsed > 5) {
          const remaining = (elapsed / frac) * (1 - frac);
          msg += ` · about ${fmtTime(Math.max(1, remaining))} left`;
        }
        report('rendering', frac, msg);
      },
      opts.signal,
    );

    // 4. Check the result and store it.
    const outInfo = await probe(p.outFile);
    const { size } = await stat(p.outFile);
    const filename = `${project.name}.${p.ext}`;
    let up = 0;
    report('uploading', 0, 'Saving the result', true);
    await api.upload(p.outFile, p.mime, filename, (n) => {
      up += n;
      report('uploading', up / size, `Saving the result · ${mb(up)} of ${mb(size)}`);
    });
    let poster = false;
    if (outInfo.video) {
      try {
        const posterFile = `${workDir}/poster.jpg`;
        const at = Math.min(1, (outInfo.duration ?? p.duration) / 3);
        await runFfmpeg(['-ss', String(at), '-i', p.outFile, '-frames:v', '1', '-vf', "scale='min(720,iw)':-2", '-q:v', '3', posterFile]);
        await api.uploadPoster(posterFile);
        poster = true;
      } catch (e) {
        log(`poster skipped: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const result: JobResult = {
      filename,
      size,
      mime: p.mime,
      duration: outInfo.duration ?? p.duration,
      lossless: p.lossless,
      summary: p.summary,
      notes: p.notes,
      ...(outInfo.video ? { width: outInfo.video.displayWidth, height: outInfo.video.displayHeight } : {}),
      ...(poster ? { poster: true } : {}),
    };
    await api.done(result);
    return result;
  } catch (e) {
    const aborted = opts.signal?.aborted;
    const message = aborted
      ? 'Cancelled'
      : e instanceof PlanError
        ? e.message
        : e instanceof FfmpegError
          ? `The render failed. ${e.message}`
          : `The render failed: ${e instanceof Error ? e.message : String(e)}`;
    log(`job ${req.jobId} failed: ${message}\n${e instanceof FfmpegError ? e.log : e instanceof Error ? e.stack : ''}`);
    if (!aborted) await api.fail(message, e instanceof FfmpegError ? e.log : String(e)).catch(() => {});
    return null;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
