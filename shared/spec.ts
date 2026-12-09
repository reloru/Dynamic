// The render job description shared by the web app, the Worker and the renderer container.
// The Worker validates every project with validateProject() before a job is created; the
// container trusts what it receives.

export type MediaKind = 'video' | 'audio' | 'image';

export interface Asset {
  id: string;
  name: string;
  kind: MediaKind;
  size: number;
}

export interface Clip {
  assetId: string;
  /** Trim start in seconds (video/audio). */
  start?: number;
  /** Trim end in seconds (video/audio). Omitted means the end of the file. */
  end?: number;
  /** Seconds an image stays on screen. 0 or omitted: share the background-audio length. */
  duration?: number;
  /** 0–2, 1 = unchanged. */
  volume?: number;
  muted?: boolean;
  /** Clockwise rotation applied on top of the file's own orientation. */
  rotate?: 0 | 90 | 180 | 270;
}

export interface BackgroundAudio {
  assetId: string;
  start?: number;
  end?: number;
  /** Where the track begins on the output timeline, in seconds. */
  offset?: number;
  volume?: number;
  loop?: boolean;
  fadeIn?: number;
  fadeOut?: number;
}

export const POSITIONS = [
  'top-left', 'top', 'top-right',
  'left', 'center', 'right',
  'bottom-left', 'bottom', 'bottom-right',
] as const;
export type Position = (typeof POSITIONS)[number];

export interface ImageOverlay {
  assetId: string;
  position: Position;
  /** Overlay width as a fraction of the output width (0.05–1). */
  scale: number;
  /** 0–1. */
  opacity: number;
  /** Gap from the frame edge as a fraction of the output width (0–0.2). */
  margin: number;
  /** Optional time range on the output timeline. */
  start?: number;
  end?: number;
}

export const TRANSITIONS = ['none', 'fade', 'fadeblack', 'fadewhite', 'dissolve', 'slideleft', 'slideup', 'wipeleft', 'circleopen', 'smoothleft'] as const;
export type Transition = (typeof TRANSITIONS)[number];

export const RESOLUTIONS = ['auto', '2160', '1440', '1080', '720'] as const;
export const ASPECTS = ['auto', '16:9', '9:16', '1:1', '4:5', '4:3'] as const;
export const FPS_VALUES = ['auto', '24', '25', '30', '50', '60'] as const;
export const AUDIO_FORMATS = ['auto', 'm4a', 'mp3', 'wav', 'flac', 'alac', 'opus'] as const;

export interface VideoSettings {
  /** auto: H.264, or HEVC when a source is HDR so the HDR survives. */
  codec: 'auto' | 'h264' | 'hevc';
  /** max: visually lossless (CRF 16 H.264 / 18 HEVC). high: smaller files (CRF 20 / 22). */
  quality: 'max' | 'high';
  /** Output short-side height in pixels, or auto (largest source, capped at 2160). */
  resolution: (typeof RESOLUTIONS)[number];
  aspect: (typeof ASPECTS)[number];
  fit: 'contain' | 'blur' | 'cover';
  fps: (typeof FPS_VALUES)[number];
  /** auto keeps HDR (HLG/PQ) when the output is HEVC; sdr always tone-maps to SDR. */
  hdr: 'auto' | 'sdr';
  transition: Transition;
  transitionDuration: number;
  /** Fade from / to black at the very start / end (seconds, 0 = off). */
  fadeIn: number;
  fadeOut: number;
  /** Use stream copy (no re-encode at all) when the edit allows it. */
  lossless: boolean;
}

export interface AudioSettings {
  format: (typeof AUDIO_FORMATS)[number];
  crossfade: number;
  fadeIn: number;
  fadeOut: number;
  lossless: boolean;
}

export interface MixSettings {
  /** mix: background audio plays over the clips' own sound. replace: clips' sound is dropped. */
  mode: 'mix' | 'replace';
  /** Lower background audio automatically while the clips' own sound is loud (speech). */
  duck: boolean;
  /** EBU R128 loudness normalisation of the final mix. */
  normalize: boolean;
}

export interface Project {
  output: 'video' | 'audio';
  name: string;
  assets: Asset[];
  clips: Clip[];
  background: BackgroundAudio[];
  overlays: ImageOverlay[];
  mix: MixSettings;
  video: VideoSettings;
  audio: AudioSettings;
}

export const LIMITS = {
  clips: 60,
  background: 4,
  overlays: 4,
  assets: 80,
  /** Total bytes of input per job; the renderer has 20 GB of disk for inputs + output. */
  totalInputBytes: 7 * 1024 ** 3,
  maxImageDuration: 3600,
  maxTransition: 5,
  maxFade: 30,
} as const;

export function defaultVideoSettings(): VideoSettings {
  return {
    codec: 'auto',
    quality: 'max',
    resolution: 'auto',
    aspect: 'auto',
    fit: 'contain',
    fps: 'auto',
    hdr: 'auto',
    transition: 'none',
    transitionDuration: 0.75,
    fadeIn: 0,
    fadeOut: 0,
    lossless: true,
  };
}

export function defaultAudioSettings(): AudioSettings {
  return { format: 'auto', crossfade: 0, fadeIn: 0, fadeOut: 0, lossless: true };
}

export function defaultMixSettings(): MixSettings {
  return { mode: 'mix', duck: false, normalize: false };
}

export function emptyProject(output: 'video' | 'audio' = 'video'): Project {
  return {
    output,
    name: '',
    assets: [],
    clips: [],
    background: [],
    overlays: [],
    mix: defaultMixSettings(),
    video: defaultVideoSettings(),
    audio: defaultAudioSettings(),
  };
}

// ---------------------------------------------------------------------------
// Validation

export class SpecError extends Error {}

function fail(msg: string): never {
  throw new SpecError(msg);
}

function obj(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(`${what} must be an object`);
  return v as Record<string, unknown>;
}

function arr(v: unknown, what: string, max: number): unknown[] {
  if (!Array.isArray(v)) fail(`${what} must be a list`);
  if (v.length > max) fail(`${what}: at most ${max} allowed`);
  return v;
}

function num(v: unknown, what: string, min: number, max: number, fallback?: number): number {
  if (v === undefined || v === null) {
    if (fallback === undefined) fail(`${what} is required`);
    return fallback;
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${what} must be a number`);
  if (v < min || v > max) fail(`${what} must be between ${min} and ${max}`);
  return v;
}

function optNum(v: unknown, what: string, min: number, max: number): number | undefined {
  return v === undefined || v === null ? undefined : num(v, what, min, max);
}

function oneOf<T extends string>(v: unknown, what: string, allowed: readonly T[], fallback: T): T {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) fail(`${what} must be one of ${allowed.join(', ')}`);
  return v as T;
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function isAssetId(v: unknown): v is string {
  return typeof v === 'string' && ID_RE.test(v);
}

export function sanitizeName(name: string, fallback = 'dynamic'): string {
  const cleaned = name
    .normalize('NFKD')
    .replace(/[^\w\s.-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '')
    .slice(0, 80);
  return cleaned || fallback;
}

const MAX_SECONDS = 24 * 3600;

/** Returns a normalised copy of the project, or throws SpecError with a user-readable message. */
export function validateProject(input: unknown): Project {
  const p = obj(input, 'project');
  const output = oneOf(p.output, 'output', ['video', 'audio'] as const, 'video');

  const assets: Asset[] = arr(p.assets, 'assets', LIMITS.assets).map((a, i) => {
    const o = obj(a, `assets[${i}]`);
    if (!isAssetId(o.id)) fail(`assets[${i}].id is invalid`);
    return {
      id: o.id,
      name: typeof o.name === 'string' ? o.name.slice(0, 200) : 'file',
      kind: oneOf(o.kind, `assets[${i}].kind`, ['video', 'audio', 'image'] as const, 'video'),
      size: num(o.size, `assets[${i}].size`, 0, Number.MAX_SAFE_INTEGER, 0),
    };
  });
  const byId = new Map(assets.map((a) => [a.id, a]));
  const asset = (id: unknown, what: string): Asset => {
    if (!isAssetId(id)) fail(`${what}: missing file`);
    const a = byId.get(id);
    if (!a) fail(`${what}: file not found in project`);
    return a;
  };

  const clips: Clip[] = arr(p.clips, 'clips', LIMITS.clips).map((c, i) => {
    const o = obj(c, `clips[${i}]`);
    const a = asset(o.assetId, `clip ${i + 1}`);
    if (output === 'audio' && a.kind === 'image') fail(`clip ${i + 1}: pictures can't go in an audio-only output`);
    const clip: Clip = { assetId: a.id };
    const start = optNum(o.start, `clip ${i + 1} start`, 0, MAX_SECONDS);
    const end = optNum(o.end, `clip ${i + 1} end`, 0, MAX_SECONDS);
    if (start !== undefined && start > 0) clip.start = start;
    if (end !== undefined) clip.end = end;
    if (clip.end !== undefined && clip.end <= (clip.start ?? 0)) fail(`clip ${i + 1}: end must be after start`);
    if (a.kind === 'image') {
      clip.duration = num(o.duration, `clip ${i + 1} duration`, 0, LIMITS.maxImageDuration, 0);
      delete clip.start;
      delete clip.end;
    }
    const volume = num(o.volume, `clip ${i + 1} volume`, 0, 2, 1);
    if (volume !== 1) clip.volume = volume;
    if (o.muted === true) clip.muted = true;
    const rotate = o.rotate === undefined ? 0 : o.rotate;
    if (![0, 90, 180, 270].includes(rotate as number)) fail(`clip ${i + 1}: rotate must be 0, 90, 180 or 270`);
    if (rotate !== 0) clip.rotate = rotate as 90 | 180 | 270;
    return clip;
  });
  if (clips.length === 0) fail('Add at least one clip');

  const background: BackgroundAudio[] = arr(p.background ?? [], 'background audio', LIMITS.background).map((b, i) => {
    const o = obj(b, `background[${i}]`);
    const a = asset(o.assetId, `background audio ${i + 1}`);
    if (a.kind === 'image') fail(`background audio ${i + 1} must be an audio or video file`);
    const t: BackgroundAudio = {
      assetId: a.id,
      volume: num(o.volume, `background ${i + 1} volume`, 0, 2, 1),
      loop: bool(o.loop, false),
      offset: num(o.offset, `background ${i + 1} offset`, 0, MAX_SECONDS, 0),
      fadeIn: num(o.fadeIn, `background ${i + 1} fade in`, 0, LIMITS.maxFade, 0),
      fadeOut: num(o.fadeOut, `background ${i + 1} fade out`, 0, LIMITS.maxFade, 0),
    };
    const start = optNum(o.start, `background ${i + 1} start`, 0, MAX_SECONDS);
    const end = optNum(o.end, `background ${i + 1} end`, 0, MAX_SECONDS);
    if (start) t.start = start;
    if (end !== undefined) t.end = end;
    if (t.end !== undefined && t.end <= (t.start ?? 0)) fail(`background audio ${i + 1}: end must be after start`);
    return t;
  });

  const overlays: ImageOverlay[] = arr(p.overlays ?? [], 'overlays', LIMITS.overlays).map((v, i) => {
    const o = obj(v, `overlays[${i}]`);
    const a = asset(o.assetId, `picture overlay ${i + 1}`);
    if (a.kind !== 'image') fail(`picture overlay ${i + 1} must be a picture`);
    const ov: ImageOverlay = {
      assetId: a.id,
      position: oneOf(o.position, `overlay ${i + 1} position`, POSITIONS, 'bottom-right'),
      scale: num(o.scale, `overlay ${i + 1} size`, 0.02, 1, 0.2),
      opacity: num(o.opacity, `overlay ${i + 1} opacity`, 0, 1, 1),
      margin: num(o.margin, `overlay ${i + 1} margin`, 0, 0.2, 0.03),
    };
    const start = optNum(o.start, `overlay ${i + 1} start`, 0, MAX_SECONDS);
    const end = optNum(o.end, `overlay ${i + 1} end`, 0, MAX_SECONDS);
    if (start) ov.start = start;
    if (end !== undefined) ov.end = end;
    if (ov.end !== undefined && ov.end <= (ov.start ?? 0)) fail(`picture overlay ${i + 1}: end must be after start`);
    return ov;
  });
  if (output === 'audio' && overlays.length) fail('Picture overlays need a video output');

  const m = obj(p.mix ?? {}, 'mix');
  const mix: MixSettings = {
    mode: oneOf(m.mode, 'mix mode', ['mix', 'replace'] as const, 'mix'),
    duck: bool(m.duck, false),
    normalize: bool(m.normalize, false),
  };

  const dv = defaultVideoSettings();
  const v = obj(p.video ?? {}, 'video');
  const video: VideoSettings = {
    codec: oneOf(v.codec, 'codec', ['auto', 'h264', 'hevc'] as const, dv.codec),
    quality: oneOf(v.quality, 'quality', ['max', 'high'] as const, dv.quality),
    resolution: oneOf(v.resolution, 'resolution', RESOLUTIONS, dv.resolution),
    aspect: oneOf(v.aspect, 'aspect', ASPECTS, dv.aspect),
    fit: oneOf(v.fit, 'fit', ['contain', 'blur', 'cover'] as const, dv.fit),
    fps: oneOf(v.fps, 'frame rate', FPS_VALUES, dv.fps),
    hdr: oneOf(v.hdr, 'hdr', ['auto', 'sdr'] as const, dv.hdr),
    transition: oneOf(v.transition, 'transition', TRANSITIONS, dv.transition),
    transitionDuration: num(v.transitionDuration, 'transition length', 0.1, LIMITS.maxTransition, dv.transitionDuration),
    fadeIn: num(v.fadeIn, 'fade in', 0, LIMITS.maxFade, 0),
    fadeOut: num(v.fadeOut, 'fade out', 0, LIMITS.maxFade, 0),
    lossless: bool(v.lossless, true),
  };

  const au = obj(p.audio ?? {}, 'audio');
  const audio: AudioSettings = {
    format: oneOf(au.format, 'audio format', AUDIO_FORMATS, 'auto'),
    crossfade: num(au.crossfade, 'crossfade', 0, LIMITS.maxTransition, 0),
    fadeIn: num(au.fadeIn, 'fade in', 0, LIMITS.maxFade, 0),
    fadeOut: num(au.fadeOut, 'fade out', 0, LIMITS.maxFade, 0),
    lossless: bool(au.lossless, true),
  };

  // Only keep assets that are referenced.
  const used = new Set<string>([
    ...clips.map((c) => c.assetId),
    ...background.map((b) => b.assetId),
    ...overlays.map((o) => o.assetId),
  ]);
  const usedAssets = assets.filter((a) => used.has(a.id));
  const total = usedAssets.reduce((s, a) => s + a.size, 0);
  if (total > LIMITS.totalInputBytes) fail('The files in this project add up to more than 7 GB. Split it into smaller renders.');

  return {
    output,
    name: sanitizeName(typeof p.name === 'string' ? p.name : ''),
    assets: usedAssets,
    clips,
    background,
    overlays,
    mix,
    video,
    audio,
  };
}

// ---------------------------------------------------------------------------
// Job status, as reported by the Worker to the web app.

export type JobStage =
  | 'queued'
  | 'starting'
  | 'downloading'
  | 'probing'
  | 'rendering'
  | 'uploading'
  | 'done'
  | 'error'
  | 'cancelled';

export interface JobResult {
  filename: string;
  size: number;
  mime: string;
  duration: number;
  /** True when no stream was re-encoded. */
  lossless: boolean;
  /** Human-readable description of what was done, e.g. "H.264 CRF 16, 1920×1080, 30 fps". */
  summary: string;
  notes: string[];
  width?: number;
  height?: number;
  /** A still frame stored next to the result as `poster.jpg` (video outputs). */
  poster?: boolean;
}

export interface JobStatus {
  id: string;
  stage: JobStage;
  /** 0–1 progress within the current stage. */
  progress: number;
  message: string;
  createdAt: number;
  updatedAt: number;
  name: string;
  output: 'video' | 'audio';
  result?: JobResult;
  error?: string;
}

export function isTerminal(stage: JobStage): boolean {
  return stage === 'done' || stage === 'error' || stage === 'cancelled';
}
