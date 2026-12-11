import type { MediaKind } from '../../../shared/spec.ts';
import { readMediaMeta } from './mp4.ts';

const VIDEO_EXT = /\.(mov|mp4|m4v|mkv|webm|avi|3gp|mts|m2ts|ts|wmv|flv|mpg|mpeg)$/i;
const AUDIO_EXT = /\.(mp3|m4a|aac|wav|aif|aiff|flac|ogg|oga|opus|wma|caf|amr|alac)$/i;
const IMAGE_EXT = /\.(jpe?g|png|heic|heif|webp|gif|bmp|tiff?|avif)$/i;

export function kindOf(file: File): MediaKind | null {
  const t = file.type;
  if (t.startsWith('video/')) return 'video';
  if (t.startsWith('audio/')) return 'audio';
  if (t.startsWith('image/')) return 'image';
  if (VIDEO_EXT.test(file.name)) return 'video';
  if (AUDIO_EXT.test(file.name)) return 'audio';
  if (IMAGE_EXT.test(file.name)) return 'image';
  return null;
}

/**
 * `URL.createObjectURL` for a picked file. The result only ever goes into a media element's `src`; a `blob:` URL
 * there shows the file's bytes as media and cannot run script. Anything that is not a `blob:` URL is refused.
 * `encodeURI` leaves a blob URL (origin + UUID) unchanged, so the returned string still revokes the same object.
 */
export function objectUrl(file: Blob): string {
  const url = URL.createObjectURL(file);
  if (!url.startsWith('blob:')) {
    URL.revokeObjectURL(url);
    throw new Error('Unexpected object URL');
  }
  return encodeURI(url);
}

export interface Inspection {
  duration?: number;
  /** Displayed size (after the file's rotation). */
  width?: number;
  height?: number;
  thumb?: string;
  fps?: number;
  constantFps?: boolean;
  videoCodec?: string;
  hdr?: string;
  tenBit?: boolean;
  rotation?: number;
  audioCodec?: string;
  audioTracks?: number;
  sampleRate?: number;
  channels?: number;
}

const THUMB = 160;

function thumbFrom(source: CanvasImageSource, w: number, h: number): string | undefined {
  try {
    const scale = THUMB / Math.max(w, h);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    canvas.getContext('2d')!.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.7);
  } catch {
    return undefined;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);
}

function inspectVideo(url: string): Promise<Inspection> {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    const info: Inspection = {};
    const done = () => {
      v.removeAttribute('src');
      v.load();
      resolve(info);
    };
    v.onloadedmetadata = () => {
      info.duration = Number.isFinite(v.duration) ? v.duration : undefined;
      info.width = v.videoWidth || undefined;
      info.height = v.videoHeight || undefined;
      try {
        v.currentTime = Math.min(0.5, (info.duration ?? 1) / 3);
      } catch {
        done();
      }
    };
    v.onseeked = () => {
      if (v.videoWidth) info.thumb = thumbFrom(v, v.videoWidth, v.videoHeight);
      done();
    };
    v.onerror = done;
    v.src = url;
  });
}

function inspectAudio(url: string): Promise<Inspection> {
  return new Promise((resolve) => {
    const a = document.createElement('audio');
    a.preload = 'metadata';
    a.onloadedmetadata = () => resolve({ duration: Number.isFinite(a.duration) ? a.duration : undefined });
    a.onerror = () => resolve({});
    a.src = url;
  });
}

async function decodeImage(file: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void } | null> {
  try {
    const bmp = await createImageBitmap(file);
    return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
  } catch {
    // Fall back to an <img> element, which can decode formats createImageBitmap can't (e.g. HEIC on older Safari).
  }
  return new Promise((resolve) => {
    const url = objectUrl(file);
    const img = new Image();
    img.onload = () => resolve({ source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

export async function inspect(file: File, kind: MediaKind, url: string): Promise<Inspection> {
  if (kind === 'video' || kind === 'audio') {
    const [meta, el] = await Promise.all([
      readMediaMeta(file),
      kind === 'video' ? withTimeout(inspectVideo(url), 10000, {}) : withTimeout(inspectAudio(url), 8000, {}),
    ]);
    const info: Inspection = { ...el };
    if (meta) {
      if (meta.duration) info.duration = meta.duration;
      const v = meta.video;
      if (v) {
        if (v.displayWidth && v.displayHeight) {
          info.width = v.displayWidth;
          info.height = v.displayHeight;
        }
        Object.assign(info, { fps: v.fps, constantFps: v.constantFps, videoCodec: v.codec, hdr: v.hdr, tenBit: v.tenBit, rotation: v.rotation });
      }
      const a = meta.audio[0];
      if (a) Object.assign(info, { audioCodec: a.codec, audioTracks: meta.audio.length, sampleRate: a.sampleRate, channels: a.channels });
    }
    for (const k of Object.keys(info) as Array<keyof Inspection>) if (info[k] === undefined) delete info[k];
    return info;
  }
  const img = await decodeImage(file);
  if (!img) return {};
  const info = { width: img.width, height: img.height, thumb: thumbFrom(img.source, img.width, img.height) };
  img.close();
  return info;
}

const MAX_IMAGE_SIDE = 4096;

/**
 * Pictures are uploaded as PNG with the camera's orientation applied (browsers apply EXIF
 * rotation when decoding), capped at 4096 px on the long side, which covers 4K video.
 * If the browser can't decode the file it is uploaded as-is and the server converts it.
 */
export async function normalizeImage(file: File): Promise<File> {
  const img = await decodeImage(file);
  if (!img) return file;
  try {
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img.source, 0, 0, w, h);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
    if (!blob) return file;
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.png', { type: 'image/png', lastModified: file.lastModified });
  } finally {
    img.close();
  }
}
