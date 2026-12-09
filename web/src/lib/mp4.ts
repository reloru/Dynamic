// Reads technical details straight from an MP4 / MOV / M4A file's index (the `moov` box):
// duration, resolution, rotation, frame rate, codecs, HDR and audio format. Only the index is
// read, never the media data, so a multi-gigabyte video costs a few small reads, and it works
// in browsers that can't play the file (e.g. HEVC in desktop Chrome).
// The frame-rate logic follows GitFrame's `readFrameTiming`: the commonest frame duration in
// `stts` gives the exact rate of a steady clip, the average describes a variable one.

export interface BlobLike {
  readonly size: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

export interface VideoMeta {
  codec: string;
  width: number;
  height: number;
  /** Size as shown after the file's rotation is applied. */
  displayWidth: number;
  displayHeight: number;
  rotation: 0 | 90 | 180 | 270;
  fps?: number;
  /** False when frame durations vary (typical of phone recordings in low light). */
  constantFps?: boolean;
  frames?: number;
  hdr?: 'HLG' | 'HDR10' | 'Dolby Vision';
  tenBit?: boolean;
  /** Colour tags from the `colr` box (ISO/IEC 23091-2 codes: 1 = BT.709, 9 = BT.2020, 18 = HLG, 16 = PQ). */
  colour?: { primaries: number; transfer: number; matrix: number };
}

export interface AudioMeta {
  codec: string;
  sampleRate?: number;
  channels?: number;
}

export interface MediaMeta {
  duration?: number;
  video?: VideoMeta;
  /** Every audio track, first one first (iPhones can store AAC plus spatial audio). */
  audio: AudioMeta[];
}

interface Box {
  type: string;
  start: number;
  end: number;
}

const MAX_MOOV_BYTES = 64 * 1024 * 1024;
const CONSTANT_SHARE = 0.9;
const STANDARD_FPS = [24000 / 1001, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60, 100, 120, 240];

const VIDEO_CODECS: Record<string, string> = {
  avc1: 'H.264', avc3: 'H.264', hvc1: 'HEVC', hev1: 'HEVC', dvh1: 'HEVC', dvhe: 'HEVC', av01: 'AV1', vp09: 'VP9',
  apch: 'ProRes 422 HQ', apcn: 'ProRes 422', apcs: 'ProRes 422 LT', apco: 'ProRes Proxy', ap4h: 'ProRes 4444', ap4x: 'ProRes 4444 XQ',
  mp4v: 'MPEG-4', jpeg: 'Motion JPEG', mjpa: 'Motion JPEG',
};
const AUDIO_CODECS: Record<string, string> = {
  mp4a: 'AAC', alac: 'ALAC', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3', Opus: 'Opus', fLaC: 'FLAC', '.mp3': 'MP3',
  lpcm: 'PCM', sowt: 'PCM', twos: 'PCM', in24: 'PCM', in32: 'PCM', fl32: 'PCM', fl64: 'PCM', raw: 'PCM', apac: 'Spatial audio (APAC)',
};

function fourcc(v: DataView, o: number): string {
  return String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
}

function header(v: DataView, o: number, limit: number): Box | null {
  if (o + 8 > limit) return null;
  let size = v.getUint32(o);
  const type = fourcc(v, o + 4);
  let h = 8;
  if (size === 1) {
    if (o + 16 > limit) return null;
    size = Number(v.getBigUint64(o + 8));
    h = 16;
  } else if (size === 0) {
    size = limit - o;
  }
  if (size < h || o + size > limit) return null;
  return { type, start: o + h, end: o + size };
}

function children(v: DataView, parent: Box, from = parent.start): Box[] {
  const out: Box[] = [];
  let o = from;
  while (o < parent.end) {
    const b = header(v, o, parent.end);
    if (!b) break;
    out.push(b);
    o = b.end;
  }
  return out;
}

const child = (v: DataView, p: Box, type: string) => children(v, p).find((b) => b.type === type);

/** [timescale, duration] from mvhd / mdhd (same layout for both). */
function timing(v: DataView, b: Box): [number, number] | null {
  const version = v.getUint8(b.start);
  if (version === 1) {
    if (b.start + 32 > b.end) return null;
    return [v.getUint32(b.start + 20), Number(v.getBigUint64(b.start + 24))];
  }
  if (b.start + 20 > b.end) return null;
  return [v.getUint32(b.start + 12), v.getUint32(b.start + 16)];
}

/** An averaged rate, snapped to the closest standard rate it is a near miss of. */
function snap(fps: number): number {
  let best = Math.round(fps * 100) / 100;
  let bestShare = 0.005;
  for (const rate of STANDARD_FPS) {
    const share = Math.abs(fps - rate) / rate;
    if (share <= bestShare) {
      best = rate;
      bestShare = share;
    }
  }
  return best;
}

function frameRate(v: DataView, stts: Box, timescale: number): { fps: number; constant: boolean; frames: number } | null {
  const entries = v.getUint32(stts.start + 4);
  const byDelta = new Map<number, number>();
  let frames = 0;
  let ticks = 0;
  for (let i = 0; i < entries; i++) {
    const at = stts.start + 8 + i * 8;
    if (at + 8 > stts.end) break;
    const count = v.getUint32(at);
    const delta = v.getUint32(at + 4);
    if (!count || !delta) continue;
    byDelta.set(delta, (byDelta.get(delta) ?? 0) + count);
    frames += count;
    ticks += count * delta;
  }
  if (!frames || !timescale) return null;
  let dominant = 0;
  let dominantCount = 0;
  for (const [delta, count] of byDelta) {
    if (count > dominantCount) {
      dominant = delta;
      dominantCount = count;
    }
  }
  const constant = dominantCount / frames >= CONSTANT_SHARE;
  const fps = constant ? timescale / dominant : snap((frames * timescale) / ticks);
  return Number.isFinite(fps) && fps > 0 ? { fps, constant, frames } : null;
}

function rotationFrom(v: DataView, tkhd: Box): 0 | 90 | 180 | 270 {
  const version = v.getUint8(tkhd.start);
  const m = tkhd.start + (version === 1 ? 52 : 40);
  if (m + 20 > tkhd.end) return 0;
  const a = v.getInt32(m);
  const b = v.getInt32(m + 4);
  const deg = Math.round((Math.atan2(b, a) * 180) / Math.PI / 90) * 90;
  return (((deg % 360) + 360) % 360) as 0 | 90 | 180 | 270;
}

function visualEntry(v: DataView, entry: Box): Pick<VideoMeta, 'codec' | 'width' | 'height' | 'hdr' | 'tenBit' | 'colour'> {
  const codec = VIDEO_CODECS[entry.type] ?? entry.type.trim().toUpperCase();
  const width = entry.start + 28 <= entry.end ? v.getUint16(entry.start + 24) : 0;
  const height = entry.start + 28 <= entry.end ? v.getUint16(entry.start + 26) : 0;
  const out: Pick<VideoMeta, 'codec' | 'width' | 'height' | 'hdr' | 'tenBit' | 'colour'> = { codec, width, height };
  let dolby = entry.type === 'dvh1' || entry.type === 'dvhe';
  for (const b of children(v, entry, entry.start + 78)) {
    if (b.type === 'colr' && b.start + 10 <= b.end) {
      const kind = fourcc(v, b.start);
      if (kind === 'nclx' || kind === 'nclc') {
        const transfer = v.getUint16(b.start + 6);
        out.colour = { primaries: v.getUint16(b.start + 4), transfer, matrix: v.getUint16(b.start + 8) };
        if (transfer === 18) out.hdr = 'HLG';
        else if (transfer === 16) out.hdr = 'HDR10';
      }
    } else if (b.type === 'dvcC' || b.type === 'dvvC' || b.type === 'dvwC') {
      dolby = true;
    } else if (b.type === 'hvcC' && b.start + 2 <= b.end) {
      out.tenBit = (v.getUint8(b.start + 1) & 0x1f) === 2;
    } else if (b.type === 'avcC' && b.start + 2 <= b.end) {
      out.tenBit = v.getUint8(b.start + 1) === 110;
    }
  }
  if (dolby) out.hdr = 'Dolby Vision';
  return out;
}

function audioEntry(v: DataView, entry: Box): AudioMeta {
  const codec = AUDIO_CODECS[entry.type] ?? entry.type.trim().toUpperCase();
  if (entry.start + 28 > entry.end) return { codec };
  const version = v.getUint16(entry.start + 8);
  if (version === 2 && entry.start + 44 <= entry.end) {
    return { codec, sampleRate: Math.round(v.getFloat64(entry.start + 32)), channels: v.getUint32(entry.start + 40) };
  }
  return { codec, channels: v.getUint16(entry.start + 16), sampleRate: v.getUint16(entry.start + 24) };
}

export function parseMoov(v: DataView, moov: Box): MediaMeta {
  const meta: MediaMeta = { audio: [] };
  const mvhd = child(v, moov, 'mvhd');
  const mt = mvhd && timing(v, mvhd);
  if (mt && mt[0]) meta.duration = mt[1] / mt[0];
  for (const trak of children(v, moov)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(v, trak, 'mdia');
    const hdlr = mdia && child(v, mdia, 'hdlr');
    if (!mdia || !hdlr || hdlr.start + 12 > hdlr.end) continue;
    const handler = fourcc(v, hdlr.start + 8);
    const stbl = child(v, mdia, 'minf') && child(v, child(v, mdia, 'minf')!, 'stbl');
    const stsd = stbl && child(v, stbl, 'stsd');
    const entry = stsd && children(v, stsd, stsd.start + 8)[0];
    if (!entry) continue;
    if (handler === 'vide' && !meta.video) {
      const tkhd = child(v, trak, 'tkhd');
      const rotation = tkhd ? rotationFrom(v, tkhd) : 0;
      const ve = visualEntry(v, entry);
      const swap = rotation === 90 || rotation === 270;
      const video: VideoMeta = { ...ve, rotation, displayWidth: swap ? ve.height : ve.width, displayHeight: swap ? ve.width : ve.height };
      const mdhd = child(v, mdia, 'mdhd');
      const t = mdhd && timing(v, mdhd);
      const stts = stbl && child(v, stbl, 'stts');
      if (t && stts) {
        const r = frameRate(v, stts, t[0]);
        if (r) Object.assign(video, { fps: r.fps, constantFps: r.constant, frames: r.frames });
      }
      meta.video = video;
    } else if (handler === 'soun') {
      meta.audio.push(audioEntry(v, entry));
    }
  }
  return meta;
}

async function read(file: BlobLike, start: number, end: number): Promise<DataView> {
  return new DataView(await file.slice(start, end).arrayBuffer());
}

/** Details of an MP4/MOV/M4A file, or null for other formats or unreadable files. */
export async function readMediaMeta(file: BlobLike): Promise<MediaMeta | null> {
  try {
    let offset = 0;
    let first = true;
    while (offset + 8 <= file.size) {
      const head = await read(file, offset, Math.min(file.size, offset + 16));
      let size = head.getUint32(0);
      const type = fourcc(head, 4);
      if (first && !['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'uuid', 'pnot'].includes(type)) return null;
      first = false;
      let h = 8;
      if (size === 1) {
        size = Number(head.getBigUint64(8));
        h = 16;
      } else if (size === 0) {
        size = file.size - offset;
      }
      if (size < h || offset + size > file.size) return null;
      if (type === 'moov') {
        if (size - h > MAX_MOOV_BYTES) return null;
        const view = await read(file, offset + h, offset + size);
        return parseMoov(view, { type: 'moov', start: 0, end: view.byteLength });
      }
      offset += size;
    }
    return null;
  } catch {
    return null;
  }
}
