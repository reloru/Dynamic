import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Asset, JobResult, JobStage, MediaKind, Project } from '../../shared/spec.ts';
import { defaultAudioSettings, defaultMixSettings, defaultVideoSettings } from '../../shared/spec.ts';
import { runJob, type JobApi } from '../src/job.ts';
import { probe, type MediaInfo } from '../src/probe.ts';

const exec = promisify(execFile);

export async function ff(args: string[]) {
  await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 64 * 1024 * 1024 });
}

const AAC = ['-c:a', 'aac', '-b:a', '192k'];
const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '30'];

/** Generates the fixture set once per run. */
export async function makeFixtures(): Promise<Record<string, string>> {
  const dir = await mkdtemp(join(tmpdir(), 'dyn-fx-'));
  const f = (name: string) => join(dir, name);
  const jobs: Array<Promise<void>> = [];
  const add = (name: string, args: string[]) => jobs.push(ff([...args, f(name)]));

  add('a1080.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=3', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=3', '-ac', '2', ...X264, ...AAC, '-shortest']);
  add('b1080.mp4', ['-f', 'lavfi', '-i', 'smptehdbars=s=1920x1080:r=30:d=2', '-f', 'lavfi', '-i', 'sine=f=660:r=48000:d=2', '-ac', '2', ...X264, ...AAC, '-shortest']);
  add('c720p60_silent.mp4', ['-f', 'lavfi', '-i', 'testsrc=s=1280x720:r=60:d=2', ...X264]);
  add('vertical.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=1080x1920:r=30:d=2', '-f', 'lavfi', '-i', 'sine=f=330:r=44100:d=2', '-ac', '1', ...X264, ...AAC, '-shortest']);
  add('hlg.mov', [
    '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=2', '-f', 'lavfi', '-i', 'sine=f=550:r=48000:d=2', '-ac', '2',
    '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1',
    '-x265-params', 'log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc',
    '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', ...AAC, '-shortest',
  ]);
  add('photo.png', ['-f', 'lavfi', '-i', 'testsrc=s=1600x1200:d=1', '-frames:v', '1']);
  add('portrait.jpg', ['-f', 'lavfi', '-i', 'mandelbrot=s=900x1600', '-frames:v', '1', '-q:v', '2']);
  add('logo.png', ['-f', 'lavfi', '-i', 'color=c=red@0.6:s=400x200,format=rgba', '-frames:v', '1']);
  add('music.mp3', ['-f', 'lavfi', '-i', 'sine=f=220:r=44100:d=8', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '192k']);
  add('short.mp3', ['-f', 'lavfi', '-i', 'sine=f=880:r=44100:d=2', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '192k']);
  add('voice24.wav', ['-f', 'lavfi', '-i', 'sine=f=300:r=48000:d=3', '-ac', '1', '-c:a', 'pcm_s24le']);
  add('songA.m4a', ['-f', 'lavfi', '-i', 'sine=f=500:r=44100:d=3', '-ac', '2', ...AAC]);
  add('songB.m4a', ['-f', 'lavfi', '-i', 'sine=f=600:r=44100:d=2', '-ac', '2', ...AAC]);
  await Promise.all(jobs);
  // A copy of a1080 whose display matrix says "rotate 90°" (as phones record portrait video).
  await ff(['-display_rotation', '90', '-i', f('a1080.mp4'), '-c', 'copy', f('rotated.mp4')]);
  const out: Record<string, string> = {};
  for (const name of ['a1080.mp4', 'b1080.mp4', 'c720p60_silent.mp4', 'vertical.mp4', 'hlg.mov', 'photo.png', 'portrait.jpg', 'logo.png', 'music.mp3', 'short.mp3', 'voice24.wav', 'songA.m4a', 'songB.m4a', 'rotated.mp4']) {
    out[name] = f(name);
  }
  return out;
}

let counter = 0;

export function asset(fixtures: Record<string, string>, name: string): Asset & { path: string } {
  const kind: MediaKind = /\.(png|jpe?g)$/.test(name) ? 'image' : /\.(mp3|wav|m4a)$/.test(name) ? 'audio' : 'video';
  counter++;
  return { id: `asset${String(counter).padStart(6, '0')}`, name, kind, size: 1, path: fixtures[name] };
}

export function project(output: 'video' | 'audio', parts: Partial<Project> & { assets: Array<Asset & { path?: string }> }): Project {
  return {
    output,
    name: 'test',
    clips: [],
    background: [],
    overlays: [],
    mix: defaultMixSettings(),
    video: defaultVideoSettings(),
    audio: defaultAudioSettings(),
    ...parts,
    assets: parts.assets.map(({ id, name, kind, size }) => ({ id, name, kind, size })),
  };
}

export class FakeApi implements JobApi {
  result: JobResult | null = null;
  error: string | null = null;
  errorLog = '';
  stages: JobStage[] = [];
  outPath = '';
  sources: Map<string, string>;
  outDir: string;

  constructor(sources: Map<string, string>, outDir: string) {
    this.sources = sources;
    this.outDir = outDir;
  }

  async download(assetId: string, dest: string, onBytes: (n: number) => void): Promise<number> {
    const src = this.sources.get(assetId);
    if (!src) throw new Error(`unknown asset ${assetId}`);
    await copyFile(src, dest);
    const { size } = await stat(dest);
    onBytes(size);
    return size;
  }

  async upload(file: string, _mime: string, filename: string, onBytes: (n: number) => void): Promise<number> {
    this.outPath = join(this.outDir, filename);
    await copyFile(file, this.outPath);
    const { size } = await stat(file);
    onBytes(size);
    return size;
  }

  posterPath = '';

  async uploadPoster(file: string): Promise<void> {
    this.posterPath = join(this.outDir, 'poster.jpg');
    await copyFile(file, this.posterPath);
  }

  async progress(stage: JobStage): Promise<void> {
    if (this.stages[this.stages.length - 1] !== stage) this.stages.push(stage);
  }

  async done(result: JobResult): Promise<void> {
    this.result = result;
  }

  async fail(error: string, log: string): Promise<void> {
    this.error = error;
    this.errorLog = log;
  }
}

export interface RenderOutcome {
  api: FakeApi;
  result: JobResult | null;
  info: MediaInfo | null;
}

export async function render(p: Project, assets: Array<Asset & { path: string }>): Promise<RenderOutcome> {
  const root = await mkdtemp(join(tmpdir(), 'dyn-job-'));
  const outDir = join(root, 'out');
  await mkdir(outDir, { recursive: true });
  const api = new FakeApi(new Map(assets.map((a) => [a.id, a.path])), outDir);
  const jobId = `job${++counter}`;
  const logs: string[] = [];
  const result = await runJob({ jobId, project: p }, api, { workRoot: join(root, 'work'), log: (m) => logs.push(m) });
  if (!result && process.env.DEBUG) console.error(logs.join('\n'));
  const info = result ? await probe(api.outPath) : null;
  return { api, result, info };
}

/** Rough mean of a channel over a whole file, via ffmpeg's volumedetect. */
export async function meanVolume(path: string): Promise<number> {
  const { stderr } = await exec('ffmpeg', ['-hide_banner', '-i', path, '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-'], { maxBuffer: 16 * 1024 * 1024 });
  const m = /mean_volume:\s*(-?[\d.]+) dB/.exec(stderr);
  return m ? Number(m[1]) : -Infinity;
}
