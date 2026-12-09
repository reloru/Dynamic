import type { Asset, BackgroundAudio, Clip, ImageOverlay, Project } from '../../shared/spec.ts';
import type { AudioInfo, MediaInfo, VideoInfo } from './probe.ts';

export class PlanError extends Error {}

export interface Plan {
  args: string[];
  files: Array<{ path: string; content: string }>;
  outFile: string;
  ext: string;
  mime: string;
  /** Expected output duration in seconds (drives the progress bar). */
  duration: number;
  lossless: boolean;
  summary: string;
  notes: string[];
  width?: number;
  height?: number;
}

export interface PlanInput {
  project: Project;
  media: Map<string, MediaInfo>;
  workDir: string;
}

interface Segment {
  index: number;
  clip: Clip;
  asset: Asset;
  info: MediaInfo;
  /** Trim start within the source. */
  start: number;
  duration: number;
  /** Full length of the relevant stream in the source. */
  sourceDuration: number;
  trimmed: boolean;
}

const AR = 48000;
const VIDEO_MP4_CODECS = new Set(['h264', 'hevc', 'av1', 'mpeg4', 'vp9']);
const AUDIO_MP4_CODECS = new Set(['aac', 'mp3', 'alac', 'ac3', 'eac3', 'opus', 'flac']);

const fmt = (n: number) => {
  const s = n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
};
const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

class Builder {
  inputs: string[][] = [];
  graph: string[] = [];
  private label = 0;

  input(opts: string[], path: string): number {
    this.inputs.push([...opts, '-i', path]);
    return this.inputs.length - 1;
  }

  tmp(prefix: string): string {
    return `${prefix}${this.label++}`;
  }

  add(chain: string) {
    this.graph.push(chain);
  }
}

function infoOf(input: PlanInput, assetId: string): { asset: Asset; info: MediaInfo } {
  const asset = input.project.assets.find((a) => a.id === assetId);
  const info = input.media.get(assetId);
  if (!asset || !info) throw new PlanError(`A file is missing from the render (${assetId}).`);
  return { asset, info };
}

function streamDuration(info: MediaInfo, which: 'video' | 'audio'): number {
  const s = which === 'video' ? info.video?.duration : info.audio?.duration;
  const d = s && s > 0 ? s : info.duration;
  return d && d > 0 ? d : 0;
}

/** Length of a background track before looping/clipping to the timeline. */
function backgroundLength(input: PlanInput, b: BackgroundAudio): number {
  const { info } = infoOf(input, b.assetId);
  const full = streamDuration(info, 'audio');
  const start = Math.min(b.start ?? 0, full);
  const end = Math.min(b.end ?? full, full);
  return Math.max(0, end - start);
}

function buildSegments(input: PlanInput, mode: 'video' | 'audio', notes: string[]): Segment[] {
  const { project } = input;
  const segs: Segment[] = [];
  const autoImages: Segment[] = [];
  project.clips.forEach((clip, index) => {
    const { asset, info } = infoOf(input, clip.assetId);
    const n = index + 1;
    if (asset.kind === 'image' || info.isStill) {
      if (mode === 'audio') throw new PlanError(`Clip ${n} is a picture; audio outputs can only use audio or video files.`);
      if (!info.video) throw new PlanError(`Clip ${n} (${asset.name}) could not be read as a picture.`);
      const seg: Segment = { index, clip, asset: { ...asset, kind: 'image' }, info, start: 0, duration: clip.duration ?? 0, sourceDuration: 0, trimmed: false };
      if (!(seg.duration > 0)) autoImages.push(seg);
      segs.push(seg);
      return;
    }
    const kind: 'video' | 'audio' = mode === 'video' && info.video ? 'video' : 'audio';
    if (kind === 'audio' && !info.audio) {
      throw new PlanError(
        mode === 'audio' ? `Clip ${n} (${asset.name}) has no sound to use.` : `Clip ${n} (${asset.name}) has no picture or sound.`,
      );
    }
    const full = streamDuration(info, kind);
    if (!(full > 0)) throw new PlanError(`Clip ${n} (${asset.name}) has no readable duration.`);
    const start = Math.min(clip.start ?? 0, full);
    const end = Math.min(clip.end ?? full, full);
    const duration = end - start;
    if (duration < 0.05) throw new PlanError(`Clip ${n} (${asset.name}) is empty after trimming.`);
    segs.push({
      index,
      clip,
      asset: { ...asset, kind },
      info,
      start,
      duration,
      sourceDuration: full,
      trimmed: start > 0.001 || end < full - 0.01,
    });
  });

  if (autoImages.length) {
    const bgLen = Math.max(0, ...project.background.map((b) => (b.offset ?? 0) + backgroundLength(input, b)));
    const fixed = segs.filter((s) => !autoImages.includes(s)).reduce((t, s) => t + s.duration, 0);
    let share = 5;
    if (bgLen > 0) {
      let available = bgLen - fixed;
      const t = transitionLength(project, segs.length);
      if (t > 0) available += (segs.length - 1) * t;
      share = Math.max(1, available / autoImages.length);
      notes.push(
        autoImages.length > 1
          ? `${autoImages.length} pictures share the audio length (${fmtTime(share)} each).`
          : segs.length === 1
            ? `The picture stays on screen for the full ${fmtTime(share)} of audio.`
            : `The picture fills the rest of the audio (${fmtTime(share)}).`,
      );
    } else {
      notes.push(autoImages.length === 1 ? 'The picture shows for 5 s.' : `${autoImages.length} pictures show for 5 s each.`);
    }
    for (const s of autoImages) s.duration = share;
  }
  return segs;
}

function transitionLength(project: Project, count: number): number {
  if (project.output !== 'video' || project.video.transition === 'none' || count < 2) return 0;
  return project.video.transitionDuration;
}

export function fmtTime(sec: number): string {
  if (sec < 60) return `${Math.round(sec * 10) / 10} s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec - m * 60);
  if (m < 60) return `${m}:${String(s).padStart(2, '0')}`;
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Shared audio pieces

/** In replace mode the clips' own sound is dropped in favour of the background tracks (video output only). */
function replaceMode(project: Project): boolean {
  return project.output === 'video' && project.mix.mode === 'replace' && project.background.length > 0;
}

interface AudioFormat {
  rate: number;
  layout: 'mono' | 'stereo';
}

/** Per-segment audio chain producing exactly `duration` seconds at the common format. */
function segmentAudio(b: Builder, seg: Segment, inputIndex: number | null, af: AudioFormat): string {
  const out = b.tmp('a');
  const volume = seg.clip.muted ? 0 : seg.clip.volume ?? 1;
  if (inputIndex === null || volume === 0 || !seg.info.audio) {
    b.add(`anullsrc=r=${af.rate}:cl=${af.layout},atrim=end=${fmt(seg.duration)}[${out}]`);
    return out;
  }
  const parts = [
    `[${inputIndex}:${seg.info.audio.index}]asetpts=PTS-STARTPTS`,
    `aresample=${af.rate}`,
    `aformat=sample_fmts=fltp:channel_layouts=${af.layout}`,
  ];
  if (volume !== 1) parts.push(`volume=${fmt(volume)}`);
  parts.push(`atrim=end=${fmt(seg.duration)}`, `apad=whole_dur=${fmt(seg.duration)}`);
  b.add(`${parts.join(',')}[${out}]`);
  return out;
}

function joinAudio(b: Builder, labels: string[], crossfade: number): string {
  if (labels.length === 1) return labels[0];
  if (crossfade > 0) {
    let prev = labels[0];
    for (let i = 1; i < labels.length; i++) {
      const out = b.tmp('ax');
      b.add(`[${prev}][${labels[i]}]acrossfade=d=${fmt(crossfade)}:c1=tri:c2=tri[${out}]`);
      prev = out;
    }
    return prev;
  }
  const out = b.tmp('acat');
  b.add(`${labels.map((l) => `[${l}]`).join('')}concat=n=${labels.length}:v=0:a=1[${out}]`);
  return out;
}

/**
 * Mixes background tracks over `main` (or over silence in replace mode), applies fades,
 * loudness normalisation / limiting, and returns the final label.
 */
function finishAudio(
  b: Builder,
  input: PlanInput,
  main: string | null,
  total: number,
  af: AudioFormat,
  fadeIn: number,
  fadeOut: number,
  notes: string[],
): string {
  const { project } = input;
  const tracks = project.background;
  let base = main;
  const replace = replaceMode(project);
  if (main && replace) throw new PlanError('internal: clip audio built in replace mode');
  if (!base) {
    base = b.tmp('sil');
    b.add(`anullsrc=r=${af.rate}:cl=${af.layout},atrim=end=${fmt(total)}[${base}]`);
  }
  let out = base;

  if (tracks.length) {
    const bgLabels: string[] = [];
    tracks.forEach((t, i) => {
      const { info } = infoOf(input, t.assetId);
      if (!info.audio) throw new PlanError(`Background audio ${i + 1} has no sound.`);
      const offset = Math.min(t.offset ?? 0, total);
      const room = total - offset;
      if (room <= 0.01) {
        notes.push(`Background audio ${i + 1} starts after the end of the video, so it was skipped.`);
        return;
      }
      const full = streamDuration(info, 'audio');
      const start = Math.min(t.start ?? 0, full);
      const len = backgroundLength(input, t);
      if (len < 0.05) throw new PlanError(`Background audio ${i + 1} is empty after trimming.`);
      const loop = !!t.loop && len < room;
      const opts = loop ? [] : ['-ss', fmt(start), '-t', fmt(Math.min(len, room))];
      const idx = b.input(opts, info.path);
      const parts = [`[${idx}:${info.audio.index}]asetpts=PTS-STARTPTS`, `aresample=${af.rate}`, `aformat=sample_fmts=fltp:channel_layouts=${af.layout}`];
      if (loop) {
        parts.push(
          `atrim=start=${fmt(start)}:end=${fmt(start + len)}`,
          'asetpts=PTS-STARTPTS',
          `aloop=loop=-1:size=${Math.ceil(len * af.rate)}`,
          `atrim=end=${fmt(room)}`,
        );
      }
      const playLen = loop ? room : Math.min(len, room);
      if ((t.volume ?? 1) !== 1) parts.push(`volume=${fmt(t.volume ?? 1)}`);
      if (t.fadeIn) parts.push(`afade=t=in:st=0:d=${fmt(Math.min(t.fadeIn, playLen))}`);
      if (t.fadeOut) {
        const d = Math.min(t.fadeOut, playLen);
        parts.push(`afade=t=out:st=${fmt(playLen - d)}:d=${fmt(d)}`);
      }
      if (offset > 0) parts.push(`adelay=delays=${Math.round(offset * 1000)}:all=1`);
      parts.push(`apad=whole_dur=${fmt(total)}`, `atrim=end=${fmt(total)}`);
      const label = b.tmp('bg');
      b.add(`${parts.join(',')}[${label}]`);
      bgLabels.push(label);
    });

    if (bgLabels.length) {
      let bg = bgLabels[0];
      if (bgLabels.length > 1) {
        bg = b.tmp('bgmix');
        b.add(`${bgLabels.map((l) => `[${l}]`).join('')}amix=inputs=${bgLabels.length}:duration=first:dropout_transition=0:normalize=0[${bg}]`);
      }
      if (project.mix.duck && !replace && main) {
        const mainA = b.tmp('am');
        const side = b.tmp('sc');
        b.add(`[${out}]asplit=2[${mainA}][${side}]`);
        const ducked = b.tmp('duck');
        b.add(`[${bg}][${side}]sidechaincompress=threshold=0.015:ratio=8:attack=20:release=400:makeup=1[${ducked}]`);
        out = mainA;
        bg = ducked;
        notes.push('Background audio ducks under the clips’ own sound.');
      }
      const mixed = b.tmp('mix');
      b.add(`[${out}][${bg}]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[${mixed}]`);
      out = mixed;
      if (replace) notes.push('The clips’ own sound was replaced by the background audio.');
    }
  }

  const post: string[] = [];
  if (fadeIn > 0) post.push(`afade=t=in:st=0:d=${fmt(Math.min(fadeIn, total))}`);
  if (fadeOut > 0) {
    const d = Math.min(fadeOut, total);
    post.push(`afade=t=out:st=${fmt(total - d)}:d=${fmt(d)}`);
  }
  if (project.mix.normalize) {
    post.push('loudnorm=I=-14:TP=-1.0:LRA=11', `aresample=${af.rate}`);
    notes.push('Loudness normalised to −14 LUFS.');
  } else if (tracks.length && !replace) {
    post.push('alimiter=limit=0.98:level=false');
  }
  if (post.length) {
    const label = b.tmp('afin');
    b.add(`[${out}]${post.join(',')}[${label}]`);
    out = label;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Video output

interface ColorTarget {
  hdr: 'hlg' | 'pq' | null;
  trc: string;
  primaries: string;
  matrix: string;
  pix: string;
  zMatrix: string;
}

function displaySize(info: MediaInfo, rotate: number): { w: number; h: number } {
  const v = info.video!;
  const swap = rotate === 90 || rotate === 270;
  return swap ? { w: v.displayHeight, h: v.displayWidth } : { w: v.displayWidth, h: v.displayHeight };
}

const ASPECT_VALUES: Record<string, number> = { '16:9': 16 / 9, '9:16': 9 / 16, '1:1': 1, '4:5': 4 / 5, '4:3': 4 / 3 };

function targetSize(project: Project, segs: Segment[]): { width: number; height: number } {
  const visual = segs.filter((s) => s.asset.kind !== 'audio' && s.info.video);
  const videos = visual.filter((s) => s.asset.kind === 'video');
  let aspect = 16 / 9;
  let refW = 0;
  let refH = 0;
  if (project.video.aspect !== 'auto') {
    aspect = ASPECT_VALUES[project.video.aspect];
  } else if (visual.length) {
    const first = displaySize(visual[0].info, visual[0].clip.rotate ?? 0);
    refW = first.w;
    refH = first.h;
    aspect = first.w / first.h;
  }
  let short: number;
  if (project.video.resolution !== 'auto') {
    short = Number(project.video.resolution);
  } else if (videos.length) {
    short = Math.min(2160, Math.max(...videos.map((s) => {
      const d = displaySize(s.info, s.clip.rotate ?? 0);
      return Math.min(d.w, d.h);
    })));
  } else if (visual.length) {
    const largest = Math.max(...visual.map((s) => {
      const d = displaySize(s.info, s.clip.rotate ?? 0);
      return Math.min(d.w, d.h);
    }));
    short = Math.min(2160, Math.max(1080, largest));
  } else {
    short = 1080;
  }
  let width: number;
  let height: number;
  if (refW && Math.min(refW, refH) === short) {
    width = even(refW);
    height = even(refH);
  } else if (aspect >= 1) {
    height = even(short);
    width = even(short * aspect);
  } else {
    width = even(short);
    height = even(short / aspect);
  }
  const long = Math.max(width, height);
  if (long > 4096) {
    const k = 4096 / long;
    width = even(width * k);
    height = even(height * k);
  }
  return { width, height };
}

function targetFps(project: Project, segs: Segment[]): { num: number; den: number; value: number } {
  if (project.video.fps !== 'auto') {
    const v = Number(project.video.fps);
    return { num: v, den: 1, value: v };
  }
  const videos = segs.filter((s) => s.asset.kind === 'video' && s.info.video);
  if (!videos.length) return { num: 30, den: 1, value: 30 };
  let best = videos[0].info.video!;
  for (const s of videos) if (s.info.video!.fps > best.fps) best = s.info.video!;
  if (best.fps > 60.5) return { num: 60, den: 1, value: 60 };
  if (best.fps < 23) return { num: 30, den: 1, value: 30 };
  return { num: best.fpsNum, den: best.fpsDen, value: best.fps };
}

function sameVideo(a: VideoInfo, b: VideoInfo): boolean {
  return (
    a.codec === b.codec &&
    a.profile === b.profile &&
    a.codecTag === b.codecTag &&
    a.width === b.width &&
    a.height === b.height &&
    a.pixFmt === b.pixFmt &&
    a.rotation === b.rotation &&
    a.colorTransfer === b.colorTransfer &&
    a.colorPrimaries === b.colorPrimaries &&
    a.rFrameRate === b.rFrameRate &&
    a.timeBase === b.timeBase &&
    a.extradataHash === b.extradataHash
  );
}

function sameAudio(a: AudioInfo, b: AudioInfo): boolean {
  return (
    a.codec === b.codec &&
    a.profile === b.profile &&
    a.sampleRate === b.sampleRate &&
    a.channels === b.channels &&
    a.audioIndex === b.audioIndex &&
    a.extradataHash === b.extradataHash
  );
}

function needsAudioProcessing(project: Project, segs: Segment[]): boolean {
  return (
    project.background.length > 0 ||
    project.mix.normalize ||
    segs.some((s) => s.clip.muted || (s.clip.volume ?? 1) !== 1)
  );
}

// Source colour tags zscale understands; anything else is treated as BT.709.
const Z_TRANSFER = new Set(['bt709', 'bt470m', 'bt470bg', 'smpte170m', 'smpte240m', 'linear', 'iec61966-2-1', 'iec61966-2-4', 'bt2020-10', 'bt2020-12']);
const Z_PRIMARIES = new Set(['bt709', 'bt470m', 'bt470bg', 'smpte170m', 'smpte240m', 'film', 'bt2020', 'smpte428', 'smpte431', 'smpte432', 'jedec-p22', 'ebu3213']);
const Z_MATRIX = new Set(['bt709', 'fcc', 'bt470bg', 'smpte170m', 'smpte240m', 'bt2020nc', 'bt2020c']);

function colorChain(info: MediaInfo, isImage: boolean, target: ColorTarget, notes: Set<string>): string[] {
  if (isImage) {
    if (!target.hdr) return [];
    return [`zscale=tin=iec61966-2-1:pin=bt709:t=${target.trc}:p=bt2020:m=bt2020nc:r=tv:npl=203`, `format=${target.pix}`];
  }
  const v = info.video!;
  const srcHdr = v.hdr;
  if (!target.hdr && srcHdr) {
    notes.add('HDR footage was tone-mapped to SDR.');
    return [
      `zscale=tin=${v.colorTransfer}:pin=bt2020:min=bt2020nc:rin=tv:t=linear:npl=100`,
      'format=gbrpf32le',
      'zscale=p=bt709',
      'tonemap=tonemap=mobius:desat=0',
      'zscale=t=bt709:m=bt709:r=tv',
      `format=${target.pix}`,
    ];
  }
  if (target.hdr && !srcHdr) {
    notes.add('SDR clips were placed into the HDR output.');
    const tin = Z_TRANSFER.has(v.colorTransfer ?? '') ? v.colorTransfer : 'bt709';
    const pin = Z_PRIMARIES.has(v.colorPrimaries ?? '') ? v.colorPrimaries : 'bt709';
    const min = Z_MATRIX.has(v.colorSpace ?? '') ? v.colorSpace : 'bt709';
    return [`zscale=tin=${tin}:pin=${pin}:min=${min}:t=${target.trc}:p=bt2020:m=bt2020nc:r=tv:npl=203`, `format=${target.pix}`];
  }
  if (target.hdr && srcHdr && v.colorTransfer !== target.trc) {
    notes.add('HDR clips were converted to a common HDR format.');
    return [`zscale=tin=${v.colorTransfer}:pin=bt2020:min=bt2020nc:t=${target.trc}:p=bt2020:m=bt2020nc:r=tv:npl=1000`, `format=${target.pix}`];
  }
  return [];
}

function fitChain(b: Builder, src: string, out: string, d: { w: number; h: number }, W: number, H: number, fit: string, target: ColorTarget, pre: string[]) {
  const scaleOpts = `flags=lanczos:out_color_matrix=${target.zMatrix}:out_range=tv`;
  const head = pre.length ? `${pre.join(',')},` : '';
  const sameAspect = Math.abs(d.w / d.h - W / H) < 0.005;
  if (sameAspect || fit === 'contain') {
    b.add(
      `[${src}]${head}scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2:${scaleOpts},` +
        `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=${target.pix}[${out}]`,
    );
  } else if (fit === 'cover') {
    b.add(
      `[${src}]${head}scale=${W}:${H}:force_original_aspect_ratio=increase:force_divisible_by=2:${scaleOpts},` +
        `crop=${W}:${H},setsar=1,format=${target.pix}[${out}]`,
    );
  } else {
    const bw = even(W / 8);
    const bh = even(H / 8);
    const a = b.tmp('fa');
    const c = b.tmp('fb');
    const bg = b.tmp('fbg');
    const fg = b.tmp('ffg');
    b.add(`[${src}]${head}format=${target.pix},split=2[${a}][${c}]`);
    b.add(
      `[${a}]scale=${bw}:${bh}:force_original_aspect_ratio=increase:force_divisible_by=2:${scaleOpts},crop=${bw}:${bh},` +
        `gblur=sigma=6,scale=${W}:${H}:flags=bicubic,setsar=1[${bg}]`,
    );
    b.add(`[${c}]scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2:${scaleOpts},setsar=1[${fg}]`);
    b.add(`[${bg}][${fg}]overlay=(W-w)/2:(H-h)/2:format=auto,format=${target.pix}[${out}]`);
  }
}

function rotateFilters(rotate: number | undefined): string[] {
  if (rotate === 90) return ['transpose=1'];
  if (rotate === 180) return ['hflip', 'vflip'];
  if (rotate === 270) return ['transpose=2'];
  return [];
}

export function overlayPosition(position: string, margin: number): { x: string; y: string } {
  const m = String(margin);
  const x = position.endsWith('left') ? m : position.endsWith('right') ? `main_w-overlay_w-${m}` : '(main_w-overlay_w)/2';
  const y = position.startsWith('top') ? m : position.startsWith('bottom') ? `main_h-overlay_h-${m}` : '(main_h-overlay_h)/2';
  return { x, y };
}

function applyOverlays(b: Builder, input: PlanInput, src: string, W: number, total: number, target: ColorTarget): string {
  let cur = src;
  input.project.overlays.forEach((o: ImageOverlay) => {
    const { info } = infoOf(input, o.assetId);
    const idx = b.input([], info.path);
    const ow = even(W * o.scale);
    const ov = b.tmp('ov');
    const chain = [`[${idx}:v]format=rgba`, `scale=${ow}:-2:flags=lanczos`];
    if (o.opacity < 1) chain.push(`colorchannelmixer=aa=${fmt(o.opacity)}`);
    b.add(`${chain.join(',')}[${ov}]`);
    const { x, y } = overlayPosition(o.position, Math.round(W * o.margin));
    const start = o.start ?? 0;
    const end = Math.min(o.end ?? total, total);
    const enable = start > 0 || end < total ? `:enable='between(t,${fmt(start)},${fmt(end)})'` : '';
    const out = b.tmp('vo');
    b.add(`[${cur}][${ov}]overlay=x=${x}:y=${y}:eof_action=repeat:format=auto${enable},format=${target.pix}[${out}]`);
    cur = out;
  });
  return cur;
}

function encoderPreset(codec: 'h264' | 'hevc', pxRate: number): string {
  const p1080_30 = 1920 * 1080 * 30;
  if (codec === 'h264') return pxRate <= p1080_30 * 2.05 ? 'slow' : 'medium';
  return pxRate <= p1080_30 * 2.05 ? 'medium' : 'fast';
}

function videoEncodeArgs(codec: 'h264' | 'hevc', quality: 'max' | 'high', target: ColorTarget, pxRate: number): { args: string[]; desc: string } {
  const preset = encoderPreset(codec, pxRate);
  const color = ['-color_primaries', target.primaries, '-color_trc', target.trc, '-colorspace', target.matrix, '-color_range', 'tv'];
  if (codec === 'h264') {
    const crf = quality === 'max' ? 16 : 20;
    return {
      args: ['-c:v', 'libx264', '-preset', preset, '-crf', String(crf), '-profile:v', 'high', '-pix_fmt', 'yuv420p', ...color],
      desc: `H.264 (CRF ${crf}, ${preset})`,
    };
  }
  const crf = quality === 'max' ? 18 : 22;
  const x265 = [`log-level=error`, `colorprim=${target.primaries}`, `transfer=${target.trc}`, `colormatrix=${target.matrix}`, 'range=limited'];
  if (target.hdr === 'hlg') x265.push('atc-sei=18', 'pic-struct=0');
  return {
    args: ['-c:v', 'libx265', '-preset', preset, '-crf', String(crf), '-pix_fmt', target.pix, '-profile:v', 'main10', '-tag:v', 'hvc1', '-x265-params', x265.join(':'), ...color],
    desc: `HEVC 10-bit${target.hdr ? ` ${target.hdr === 'hlg' ? 'HLG' : 'HDR10'} HDR` : ''} (CRF ${crf}, ${preset})`,
  };
}

const COMMON_TAIL = ['-map_metadata', '-1', '-max_muxing_queue_size', '4096'];

function planVideoCopy(input: PlanInput, segs: Segment[], notes: string[]): Plan | null {
  const { project, workDir } = input;
  const v = project.video;
  if (!v.lossless) return null;
  if (segs.some((s) => s.asset.kind !== 'video' || !s.info.video || s.trimmed || s.clip.rotate)) return null;
  if (project.overlays.length || v.transition !== 'none' || v.fadeIn > 0 || v.fadeOut > 0) return null;
  if (v.resolution !== 'auto' || v.aspect !== 'auto' || v.fps !== 'auto') return null;
  const first = segs[0].info.video!;
  if (!segs.every((s) => sameVideo(first, s.info.video!))) return null;
  if (v.codec !== 'auto' && v.codec !== first.codec) return null;
  if (first.hdr && v.hdr === 'sdr') return null;
  if (!['h264', 'hevc', 'av1', 'vp9', 'prores', 'mpeg4', 'dnxhd'].includes(first.codec)) return null;

  const total = segs.reduce((t, s) => t + s.duration, 0);
  const anyAudio = segs.some((s) => s.info.audio && !s.clip.muted);
  const fa = segs[0].info.audio;
  const audioCopy =
    !needsAudioProcessing(project, segs) &&
    !!fa &&
    segs.every((s) => s.info.audio && sameAudio(fa, s.info.audio) && s.info.audioStreams === segs[0].info.audioStreams);
  const audioNeeded = anyAudio || project.background.length > 0;
  const buildClipAudio = anyAudio && !replaceMode(project);

  const b = new Builder();
  const files: Plan['files'] = [];
  const single = segs.length === 1;
  const listPath = `${workDir}/concat.txt`;
  if (single) {
    b.input([], segs[0].info.path);
  } else {
    const lines = ['ffconcat version 1.0'];
    for (const s of segs) {
      lines.push(`file '${s.info.path}'`);
      if (!audioCopy) lines.push(`duration ${fmt(s.duration)}`);
    }
    files.push({ path: listPath, content: lines.join('\n') + '\n' });
    b.input(['-f', 'concat', '-safe', '0'], listPath);
  }

  const maps = single ? ['-map', `0:${first.index}`] : ['-map', '0:v:0'];
  const codecArgs = ['-c:v', 'copy'];
  if (first.codec === 'hevc') codecArgs.push('-tag:v', 'hvc1');
  let audioDesc = '';
  let audioCodec: string | null = null;
  if (audioNeeded) {
    if (audioCopy && fa) {
      maps.push('-map', single ? `0:${fa.index}` : `0:a:${fa.audioIndex}`);
      codecArgs.push('-c:a', 'copy');
      audioCodec = fa.codec;
      audioDesc = 'original audio';
    } else {
      const af: AudioFormat = { rate: AR, layout: 'stereo' };
      let joined: string | null = null;
      if (buildClipAudio) {
        const labels = segs.map((s) => {
          const idx = s.info.audio ? b.input([], s.info.path) : null;
          return segmentAudio(b, s, idx, af);
        });
        const silent = segs.filter((s) => !s.info.audio).length;
        if (silent) notes.push(`${plural(silent, 'clip')} had no sound; silence was added.`);
        joined = joinAudio(b, labels, 0);
      }
      const out = finishAudio(b, input, joined, total, af, 0, 0, notes);
      maps.push('-map', `[${out}]`);
      codecArgs.push('-c:a', 'aac', '-b:a', '320k', '-ar', String(AR), '-ac', '2');
      audioCodec = 'aac';
      audioDesc = 'AAC 320 kbps audio';
    }
  }

  const mp4 = VIDEO_MP4_CODECS.has(first.codec) && (!audioCodec || AUDIO_MP4_CODECS.has(audioCodec));
  const ext = mp4 ? 'mp4' : 'mov';
  const outFile = `${workDir}/output.${ext}`;
  const args = [
    ...b.inputs.flat(),
    ...(b.graph.length ? ['-filter_complex', b.graph.join(';')] : []),
    ...maps,
    ...codecArgs,
    ...COMMON_TAIL,
    '-movflags', '+faststart',
    '-f', mp4 ? 'mp4' : 'mov',
    outFile,
  ];
  const videoLossless = audioCopy || !audioNeeded;
  const d = { w: first.displayWidth, h: first.displayHeight };
  return {
    args,
    files,
    outFile,
    ext,
    mime: mp4 ? 'video/mp4' : 'video/quicktime',
    duration: total,
    lossless: videoLossless,
    summary: videoLossless
      ? `Lossless — ${single ? 'original streams copied' : `${segs.length} clips joined`} without re-encoding · ${d.w}×${d.h}`
      : `Original video copied without re-encoding · ${audioDesc} · ${d.w}×${d.h}`,
    notes,
    width: d.w,
    height: d.h,
  };
}

function planVideo(input: PlanInput): Plan {
  const { project, workDir } = input;
  const notes: string[] = [];
  const segs = buildSegments(input, 'video', notes);
  if (!segs.some((s) => s.asset.kind !== 'audio')) {
    notes.push('There are no video clips or pictures, so the picture is black.');
  }

  const copy = planVideoCopy(input, segs, notes);
  if (copy) return copy;

  const v = project.video;
  const noteSet = new Set<string>();
  const { width: W, height: H } = targetSize(project, segs);
  const fps = targetFps(project, segs);
  const fpsStr = `${fps.num}/${fps.den}`;
  const anyHdr = segs.some((s) => s.asset.kind === 'video' && s.info.video?.hdr);
  const codec: 'h264' | 'hevc' = v.codec === 'auto' ? (anyHdr && v.hdr !== 'sdr' ? 'hevc' : 'h264') : v.codec;
  let hdr: 'hlg' | 'pq' | null = null;
  if (codec === 'hevc' && v.hdr !== 'sdr' && anyHdr) {
    const firstHdr = segs.find((s) => s.asset.kind === 'video' && s.info.video?.hdr)!;
    hdr = firstHdr.info.video!.hdr;
  } else if (codec === 'h264' && anyHdr && v.hdr !== 'sdr') {
    notes.push('H.264 can’t carry HDR, so HDR clips were tone-mapped to SDR. Choose HEVC to keep HDR.');
  }
  const target: ColorTarget = hdr
    ? { hdr, trc: hdr === 'hlg' ? 'arib-std-b67' : 'smpte2084', primaries: 'bt2020', matrix: 'bt2020nc', pix: 'yuv420p10le', zMatrix: 'bt2020' }
    : { hdr: null, trc: 'bt709', primaries: 'bt709', matrix: 'bt709', pix: codec === 'hevc' ? 'yuv420p10le' : 'yuv420p', zMatrix: 'bt709' };

  let T = transitionLength(project, segs.length);
  if (T > 0) {
    const shortest = Math.min(...segs.map((s) => s.duration));
    const maxT = shortest * 0.45;
    if (T > maxT) {
      T = Math.max(0.04, Math.floor(maxT * 100) / 100);
      notes.push(`Transitions were shortened to ${fmtTime(T)} to fit the shortest clip.`);
    }
  }
  const total = segs.reduce((t, s) => t + s.duration, 0) - (segs.length - 1) * T;

  const b = new Builder();
  const af: AudioFormat = { rate: AR, layout: 'stereo' };
  const anyClipAudio = segs.some((s) => s.asset.kind !== 'image' && s.info.audio && !s.clip.muted);
  const buildClipAudio = anyClipAudio && !replaceMode(project);
  const vLabels: string[] = [];
  const aLabels: string[] = [];
  let silentClips = 0;

  for (const s of segs) {
    const out = b.tmp('v');
    if (s.asset.kind === 'image') {
      const idx = b.input(['-loop', '1', '-framerate', fpsStr, '-t', fmt(s.duration)], s.info.path);
      const pre = [...rotateFilters(s.clip.rotate), ...colorChain(s.info, true, target, noteSet)];
      fitChain(b, `${idx}:v`, out, displaySize(s.info, s.clip.rotate ?? 0), W, H, v.fit, target, pre);
      if (buildClipAudio) aLabels.push(segmentAudio(b, s, null, af));
    } else if (s.asset.kind === 'audio') {
      b.add(`color=c=black:s=${W}x${H}:r=${fpsStr}:d=${fmt(s.duration)},format=${target.pix},setsar=1[${out}]`);
      if (buildClipAudio) {
        const idx = b.input(['-ss', fmt(s.start), '-t', fmt(s.duration)], s.info.path);
        aLabels.push(segmentAudio(b, s, idx, af));
      }
    } else {
      const idx = b.input(['-ss', fmt(s.start), '-t', fmt(s.duration)], s.info.path);
      const pre = [
        'setpts=PTS-STARTPTS',
        `fps=${fpsStr}`,
        ...rotateFilters(s.clip.rotate),
        ...colorChain(s.info, false, target, noteSet),
      ];
      fitChain(b, `${idx}:${s.info.video!.index}`, out, displaySize(s.info, s.clip.rotate ?? 0), W, H, v.fit, target, pre);
      if (!s.info.audio) silentClips++;
      if (buildClipAudio) aLabels.push(segmentAudio(b, s, s.info.audio ? idx : null, af));
    }
    // Normalise timing so concat/xfade see identical streams.
    const norm = b.tmp('vn');
    b.add(`[${out}]settb=AVTB,setpts=PTS-STARTPTS,trim=end=${fmt(s.duration)},fps=${fpsStr}[${norm}]`);
    vLabels.push(norm);
  }
  if (silentClips && buildClipAudio) notes.push(`${plural(silentClips, 'clip')} had no sound; silence was added.`);

  let vJoined: string;
  let aJoined: string | null = null;
  if (segs.length === 1) {
    vJoined = vLabels[0];
    aJoined = aLabels[0] ?? null;
  } else if (T > 0) {
    let prev = vLabels[0];
    let offset = 0;
    for (let i = 1; i < vLabels.length; i++) {
      offset += segs[i - 1].duration - T;
      const out = b.tmp('xf');
      b.add(`[${prev}][${vLabels[i]}]xfade=transition=${v.transition}:duration=${fmt(T)}:offset=${fmt(offset)}[${out}]`);
      prev = out;
    }
    vJoined = prev;
    if (buildClipAudio) aJoined = joinAudio(b, aLabels, T);
  } else if (buildClipAudio) {
    vJoined = b.tmp('vcat');
    aJoined = b.tmp('acat');
    b.add(`${segs.map((_, i) => `[${vLabels[i]}][${aLabels[i]}]`).join('')}concat=n=${segs.length}:v=1:a=1[${vJoined}][${aJoined}]`);
  } else {
    vJoined = b.tmp('vcat');
    b.add(`${vLabels.map((l) => `[${l}]`).join('')}concat=n=${segs.length}:v=1:a=0[${vJoined}]`);
  }

  let vOut = applyOverlays(b, input, vJoined, W, total, target);
  const vPost: string[] = [];
  if (v.fadeIn > 0) vPost.push(`fade=t=in:st=0:d=${fmt(Math.min(v.fadeIn, total))}`);
  if (v.fadeOut > 0) {
    const d = Math.min(v.fadeOut, total);
    vPost.push(`fade=t=out:st=${fmt(total - d)}:d=${fmt(d)}`);
  }
  // ffmpeg 7 takes the file's colour tags (the `colr` box Apple players read) from the frames,
  // not from -color_* options, so tag the frames explicitly.
  vPost.push(`setparams=color_primaries=${target.primaries}:color_trc=${target.trc}:colorspace=${target.matrix}:range=tv`);
  {
    const out = b.tmp('vf');
    b.add(`[${vOut}]${vPost.join(',')}[${out}]`);
    vOut = out;
  }

  const hasAudio = anyClipAudio || project.background.length > 0;
  let aOut: string | null = null;
  if (hasAudio) {
    aOut = finishAudio(b, input, aJoined, total, af, v.fadeIn, v.fadeOut, notes);
  }

  const enc = videoEncodeArgs(codec, v.quality, target, W * H * fps.value);
  const outFile = `${workDir}/output.mp4`;
  const args = [
    ...b.inputs.flat(),
    '-filter_complex', b.graph.join(';'),
    '-map', `[${vOut}]`,
    ...(aOut ? ['-map', `[${aOut}]`, '-c:a', 'aac', '-b:a', '320k', '-ar', String(AR), '-ac', '2'] : []),
    ...enc.args,
    '-t', fmt(total),
    ...COMMON_TAIL,
    '-movflags', '+faststart',
    '-f', 'mp4',
    outFile,
  ];
  notes.push(...noteSet);
  const fpsLabel = Number.isInteger(fps.value) ? String(fps.value) : fps.value.toFixed(2);
  return {
    args,
    files: [],
    outFile,
    ext: 'mp4',
    mime: 'video/mp4',
    duration: total,
    lossless: false,
    summary: `${enc.desc} · ${W}×${H} · ${fpsLabel} fps${aOut ? ' · AAC 320 kbps' : ''}`,
    notes,
    width: W,
    height: H,
  };
}

// ---------------------------------------------------------------------------
// Audio output

interface AudioOut {
  ext: string;
  mime: string;
  muxer: string;
  args: string[];
  desc: string;
}

const COPY_CONTAINERS: Record<string, { ext: string; mime: string; muxer: string; format: string }> = {
  aac: { ext: 'm4a', mime: 'audio/mp4', muxer: 'mp4', format: 'm4a' },
  alac: { ext: 'm4a', mime: 'audio/mp4', muxer: 'mp4', format: 'alac' },
  ac3: { ext: 'm4a', mime: 'audio/mp4', muxer: 'mp4', format: 'm4a' },
  eac3: { ext: 'm4a', mime: 'audio/mp4', muxer: 'mp4', format: 'm4a' },
  mp3: { ext: 'mp3', mime: 'audio/mpeg', muxer: 'mp3', format: 'mp3' },
  flac: { ext: 'flac', mime: 'audio/flac', muxer: 'flac', format: 'flac' },
  opus: { ext: 'opus', mime: 'audio/ogg', muxer: 'opus', format: 'opus' },
  vorbis: { ext: 'ogg', mime: 'audio/ogg', muxer: 'ogg', format: 'ogg' },
  pcm_s16le: { ext: 'wav', mime: 'audio/wav', muxer: 'wav', format: 'wav' },
  pcm_s24le: { ext: 'wav', mime: 'audio/wav', muxer: 'wav', format: 'wav' },
  pcm_s32le: { ext: 'wav', mime: 'audio/wav', muxer: 'wav', format: 'wav' },
  pcm_f32le: { ext: 'wav', mime: 'audio/wav', muxer: 'wav', format: 'wav' },
};

const CODEC_LABEL: Record<string, string> = {
  aac: 'AAC', alac: 'ALAC', ac3: 'AC-3', eac3: 'E-AC-3', mp3: 'MP3', flac: 'FLAC', opus: 'Opus', vorbis: 'Vorbis',
};

function audioEncoder(format: string, layout: 'mono' | 'stereo', bits: number): AudioOut {
  const mono = layout === 'mono';
  switch (format) {
    case 'mp3':
      return { ext: 'mp3', mime: 'audio/mpeg', muxer: 'mp3', args: ['-c:a', 'libmp3lame', '-b:a', '320k'], desc: 'MP3 320 kbps' };
    case 'wav':
      return { ext: 'wav', mime: 'audio/wav', muxer: 'wav', args: ['-c:a', bits > 16 ? 'pcm_s24le' : 'pcm_s16le'], desc: `WAV ${bits > 16 ? 24 : 16}-bit` };
    case 'flac':
      return {
        ext: 'flac', mime: 'audio/flac', muxer: 'flac',
        args: ['-c:a', 'flac', '-compression_level', '8', '-sample_fmt', bits > 16 ? 's32' : 's16', ...(bits > 16 ? ['-bits_per_raw_sample', '24'] : [])],
        desc: `FLAC ${bits > 16 ? 24 : 16}-bit`,
      };
    case 'alac':
      return {
        ext: 'm4a', mime: 'audio/mp4', muxer: 'mp4',
        args: ['-c:a', 'alac', '-sample_fmt', bits > 16 ? 's32p' : 's16p', ...(bits > 16 ? ['-bits_per_raw_sample', '24'] : [])],
        desc: `ALAC ${bits > 16 ? 24 : 16}-bit`,
      };
    case 'opus':
      return { ext: 'opus', mime: 'audio/ogg', muxer: 'opus', args: ['-c:a', 'libopus', '-b:a', mono ? '128k' : '256k', '-vbr', 'on'], desc: `Opus ${mono ? 128 : 256} kbps` };
    default:
      return { ext: 'm4a', mime: 'audio/mp4', muxer: 'mp4', args: ['-c:a', 'aac', '-b:a', mono ? '192k' : '320k'], desc: `AAC ${mono ? 192 : 320} kbps` };
  }
}

function planAudio(input: PlanInput): Plan {
  const { project, workDir } = input;
  const a = project.audio;
  const notes: string[] = [];
  const segs = buildSegments(input, 'audio', notes);
  const infos = segs.map((s) => s.info.audio!);
  const total = segs.reduce((t, s) => t + s.duration, 0) - (segs.length - 1) * (segs.length > 1 ? a.crossfade : 0);

  // Lossless path: every source has the same codec parameters and nothing needs processing.
  const first = infos[0];
  const container = COPY_CONTAINERS[first.codec];
  const canCopy =
    a.lossless &&
    !!container &&
    (a.format === 'auto' || a.format === container.format || (a.format === 'm4a' && container.format === 'm4a')) &&
    !segs.some((s) => s.trimmed) &&
    !needsAudioProcessing(project, segs) &&
    a.crossfade === 0 && a.fadeIn === 0 && a.fadeOut === 0 &&
    infos.every((i) => sameAudio(first, i)) &&
    segs.every((s) => s.info.audioStreams === segs[0].info.audioStreams);

  if (canCopy) {
    const b = new Builder();
    const files: Plan['files'] = [];
    let map: string;
    if (segs.length === 1) {
      b.input([], segs[0].info.path);
      map = `0:${first.index}`;
    } else {
      const list = `${workDir}/concat.txt`;
      files.push({ path: list, content: ['ffconcat version 1.0', ...segs.map((s) => `file '${s.info.path}'`)].join('\n') + '\n' });
      b.input(['-f', 'concat', '-safe', '0'], list);
      map = `0:a:${first.audioIndex}`;
    }
    const outFile = `${workDir}/output.${container.ext}`;
    const label = CODEC_LABEL[first.codec] ?? (first.codec.startsWith('pcm_') ? 'PCM' : first.codec.toUpperCase());
    return {
      args: [
        ...b.inputs.flat(), '-map', map, '-vn', '-c:a', 'copy', ...COMMON_TAIL,
        ...(container.muxer === 'mp4' ? ['-movflags', '+faststart'] : []),
        '-f', container.muxer, outFile,
      ],
      files,
      outFile,
      ext: container.ext,
      mime: container.mime,
      duration: total,
      lossless: true,
      summary: `Lossless — original ${label} audio ${segs.length > 1 ? `from ${segs.length} files joined` : 'extracted'} without re-encoding`,
      notes,
    };
  }

  const anyLossless = infos.some((i) => i.lossless);
  let format: string = a.format;
  if (format === 'auto') {
    if (anyLossless) format = 'flac';
    else if (infos.every((i) => i.codec === 'mp3')) format = 'mp3';
    else format = 'm4a';
  }
  const rates = new Set(infos.map((i) => i.sampleRate));
  let rate = rates.size === 1 ? first.sampleRate : AR;
  if (format === 'opus') rate = 48000;
  if (format === 'mp3' && ![32000, 44100, 48000].includes(rate)) rate = rate === 22050 ? 44100 : 48000;
  if (format === 'm4a' && rate > 96000) rate = 96000;
  if (format === 'm4a' && ![8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 64000, 88200, 96000].includes(rate)) rate = 48000;
  rate = Math.min(rate, 192000);
  const layout: 'mono' | 'stereo' = infos.every((i) => i.channels === 1) && project.background.every((b) => (input.media.get(b.assetId)?.audio?.channels ?? 2) === 1) ? 'mono' : 'stereo';
  const bits = Math.max(16, ...infos.filter((i) => i.lossless).map((i) => i.bits || 16));
  const enc = audioEncoder(format, layout, bits);

  const b = new Builder();
  const af: AudioFormat = { rate, layout };
  const labels = segs.map((s) => {
    const idx = b.input(['-ss', fmt(s.start), '-t', fmt(s.duration)], s.info.path);
    return segmentAudio(b, s, idx, af);
  });
  let C = segs.length > 1 ? a.crossfade : 0;
  if (C > 0) {
    const maxC = Math.min(...segs.map((s) => s.duration)) * 0.45;
    if (C > maxC) {
      C = Math.max(0.04, Math.floor(maxC * 100) / 100);
      notes.push(`Crossfades were shortened to ${fmtTime(C)} to fit the shortest clip.`);
    }
  }
  const realTotal = segs.reduce((t, s) => t + s.duration, 0) - (segs.length - 1) * C;
  const joined = joinAudio(b, labels, C);
  const out = finishAudio(b, input, joined, realTotal, af, a.fadeIn, a.fadeOut, notes);
  const outFile = `${workDir}/output.${enc.ext}`;
  const rateLabel = rate % 1000 === 0 ? `${rate / 1000} kHz` : `${(rate / 1000).toFixed(1)} kHz`;
  if (anyLossless && ['m4a', 'mp3', 'opus'].includes(format)) notes.push('Some sources were lossless; choose FLAC, ALAC or WAV to keep them lossless.');
  return {
    args: [
      ...b.inputs.flat(),
      '-filter_complex', b.graph.join(';'),
      '-map', `[${out}]`,
      ...enc.args,
      '-ar', String(rate),
      '-ac', layout === 'mono' ? '1' : '2',
      '-t', fmt(realTotal),
      ...COMMON_TAIL,
      ...(enc.muxer === 'mp4' ? ['-movflags', '+faststart'] : []),
      '-f', enc.muxer,
      outFile,
    ],
    files: [],
    outFile,
    ext: enc.ext,
    mime: enc.mime,
    duration: realTotal,
    lossless: false,
    summary: `${enc.desc} · ${rateLabel} · ${layout}`,
    notes,
  };
}

export function plan(input: PlanInput): Plan {
  return input.project.output === 'audio' ? planAudio(input) : planVideo(input);
}
