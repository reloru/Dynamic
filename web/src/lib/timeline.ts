// The render's timeline worked out on the device, using the same rules as the server's
// planner (container/src/plan.ts): trimmed lengths, picture durations (fixed or sharing the
// background audio), transitions/crossfades clamped to 45% of the shortest clip, and where each
// background track and overlay sits. Used by the preview player and the summary bar.
import type { ImageOverlay } from '../../../shared/spec.ts';
import type { Draft, Keyed } from '../state.ts';

export interface TItem {
  index: number;
  key: string;
  assetId: string;
  kind: 'video' | 'audio' | 'image';
  name: string;
  /** Where the item begins on the output timeline. */
  start: number;
  duration: number;
  /** Trim start inside the source file. */
  srcStart: number;
  /** Effective volume of the clip's own sound (0 when muted or replaced). */
  volume: number;
  rotate: number;
}

export interface TTrack {
  key: string;
  assetId: string;
  name: string;
  offset: number;
  start: number;
  /** Length of the used part of the file. */
  len: number;
  /** How long it actually plays on the output (looping and the output end applied). */
  playLen: number;
  loop: boolean;
  volume: number;
  fadeIn: number;
  fadeOut: number;
}

export interface Timeline {
  output: 'video' | 'audio';
  items: TItem[];
  tracks: TTrack[];
  overlays: Array<Keyed<ImageOverlay> & { from: number; to: number }>;
  total: number;
  transition: string;
  /** Transition (video) or crossfade (audio) length after clamping. */
  overlap: number;
  fadeIn: number;
  fadeOut: number;
  aspect: number;
  fit: 'contain' | 'blur' | 'cover';
  replace: boolean;
  /** True when some file's length isn't known yet (times are estimates). */
  estimated: boolean;
}

const ASPECTS: Record<string, number> = { '16:9': 16 / 9, '9:16': 9 / 16, '1:1': 1, '4:5': 0.8, '4:3': 4 / 3 };

/** Output frame shape: the chosen aspect, else the first picture or video clip's shape. */
export function frameAspect(d: Draft): number {
  if (d.project.video.aspect !== 'auto') return ASPECTS[d.project.video.aspect];
  for (const c of d.project.clips) {
    const a = d.assets[c.assetId];
    if (a?.width && a.height && a.kind !== 'audio') return c.rotate === 90 || c.rotate === 270 ? a.height / a.width : a.width / a.height;
  }
  return 16 / 9;
}

/** Overlay rectangle in % of the frame (left, top, width), matching the renderer's placement. */
export function overlayBox(o: ImageOverlay, frame: number, image: number): { left: number; top: number; width: number } {
  const m = o.margin * 100;
  const width = o.scale * 100;
  const height = (width / image) * frame;
  const left = o.position.endsWith('left') ? m : o.position.endsWith('right') ? 100 - width - m : (100 - width) / 2;
  const top = o.position.startsWith('top') ? m * frame : o.position.startsWith('bottom') ? 100 - height - m * frame : (100 - height) / 2;
  return { left, top, width };
}

export function buildTimeline(d: Draft): Timeline {
  const p = d.project;
  const video = p.output === 'video';
  const replace = video && p.mix.mode === 'replace' && p.background.length > 0;
  let estimated = false;

  const tracksRaw = p.background.map((b) => {
    const a = d.assets[b.assetId];
    const full = a?.duration ?? 0;
    if (!full) estimated = true;
    const start = Math.min(b.start ?? 0, full || Infinity);
    const end = Math.min(b.end ?? (full || start + 30), full || Infinity);
    return { b, a, start, len: Math.max(0, end - start) };
  });
  const bgLength = Math.max(0, ...tracksRaw.map((t) => (t.b.offset ?? 0) + t.len));

  type Pending = Omit<TItem, 'start'> & { auto: boolean };
  const pending: Pending[] = p.clips.map((c, index) => {
    const a = d.assets[c.assetId];
    const kind: TItem['kind'] = a?.kind === 'image' ? 'image' : video && a?.kind === 'video' ? 'video' : 'audio';
    const volume = c.muted || replace ? 0 : c.volume ?? 1;
    const base = { index, key: c.key, assetId: c.assetId, kind, name: a?.name ?? 'Missing file', volume, rotate: c.rotate ?? 0 };
    if (kind === 'image') return { ...base, srcStart: 0, duration: c.duration ?? 0, auto: !(c.duration && c.duration > 0) };
    let full = a?.duration ?? 0;
    if (!full) {
      estimated = true;
      full = c.end ?? (c.start ?? 0) + 5;
    }
    const srcStart = Math.min(c.start ?? 0, full);
    const end = Math.min(c.end ?? full, full);
    return { ...base, srcStart, duration: Math.max(0.05, end - srcStart), auto: false };
  });

  let overlap = 0;
  if (pending.length > 1) overlap = video ? (p.video.transition !== 'none' ? p.video.transitionDuration : 0) : p.audio.crossfade;

  const autos = pending.filter((x) => x.auto);
  if (autos.length) {
    let share = 5;
    if (bgLength > 0) {
      const fixed = pending.filter((x) => !x.auto).reduce((t, x) => t + x.duration, 0);
      share = Math.max(1, (bgLength - fixed + overlap * (pending.length - 1)) / autos.length);
    }
    for (const x of autos) x.duration = share;
  }
  if (overlap > 0) {
    const maxOverlap = Math.min(...pending.map((x) => x.duration)) * 0.45;
    if (overlap > maxOverlap) overlap = Math.max(0.04, Math.floor(maxOverlap * 100) / 100);
  }

  const items: TItem[] = [];
  let cursor = 0;
  for (const x of pending) {
    const { auto: _auto, ...rest } = x;
    void _auto;
    items.push({ ...rest, start: cursor });
    cursor += x.duration - overlap;
  }
  const total = items.length ? cursor + overlap : 0;

  const tracks: TTrack[] = tracksRaw.map(({ b, a, start, len }) => {
    const offset = Math.min(b.offset ?? 0, total);
    const room = Math.max(0, total - offset);
    const loop = !!b.loop && len < room;
    return {
      key: b.key,
      assetId: b.assetId,
      name: a?.name ?? 'Missing file',
      offset,
      start,
      len,
      playLen: loop ? room : Math.min(len, room),
      loop,
      volume: b.volume ?? 1,
      fadeIn: b.fadeIn ?? 0,
      fadeOut: b.fadeOut ?? 0,
    };
  });

  const overlays = video
    ? p.overlays.map((o) => ({ ...o, from: o.start ?? 0, to: Math.min(o.end ?? total, total) }))
    : [];

  return {
    output: p.output,
    items,
    tracks,
    overlays,
    total,
    transition: video ? p.video.transition : 'crossfade',
    overlap,
    fadeIn: video ? p.video.fadeIn : p.audio.fadeIn,
    fadeOut: video ? p.video.fadeOut : p.audio.fadeOut,
    aspect: frameAspect(d),
    fit: p.video.fit,
    replace,
    estimated,
  };
}

/** Linear 0→1→0 envelope for an item that overlaps its neighbours by `overlap` seconds. */
export function itemEnvelope(tl: Timeline, i: number, t: number): number {
  const it = tl.items[i];
  const local = t - it.start;
  if (local < 0 || local >= it.duration) return 0;
  let g = 1;
  if (tl.overlap > 0 && i > 0 && local < tl.overlap) g = Math.min(g, local / tl.overlap);
  if (tl.overlap > 0 && i < tl.items.length - 1 && local > it.duration - tl.overlap) g = Math.min(g, (it.duration - local) / tl.overlap);
  return Math.max(0, g);
}

/** Fade from/to black (video) or silence, 0 = fully faded, 1 = untouched. */
export function masterFade(tl: Timeline, t: number): number {
  let g = 1;
  if (tl.fadeIn > 0) g = Math.min(g, t / tl.fadeIn);
  if (tl.fadeOut > 0) g = Math.min(g, (tl.total - t) / tl.fadeOut);
  return Math.max(0, Math.min(1, g));
}

/** Position inside a background track's file at output time t, or null while it's silent. */
export function trackPosition(tr: TTrack, t: number): number | null {
  const local = t - tr.offset;
  if (local < 0 || local >= tr.playLen || tr.len <= 0) return null;
  return tr.start + (tr.loop ? local % tr.len : local);
}

export function trackGain(tr: TTrack, t: number): number {
  const local = t - tr.offset;
  if (local < 0 || local >= tr.playLen) return 0;
  let g = tr.volume;
  if (tr.fadeIn > 0) g *= Math.min(1, local / tr.fadeIn);
  if (tr.fadeOut > 0) g *= Math.min(1, (tr.playLen - local) / tr.fadeOut);
  return Math.max(0, g);
}
