import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export interface VideoInfo {
  index: number;
  codec: string;
  profile?: string;
  codecTag?: string;
  width: number;
  height: number;
  /** Size as displayed, after the file's rotation metadata is applied. */
  displayWidth: number;
  displayHeight: number;
  rotation: number;
  pixFmt: string;
  bitDepth: number;
  /** Frame rate snapped to a standard rate, as num/den. */
  fpsNum: number;
  fpsDen: number;
  fps: number;
  rFrameRate: string;
  timeBase: string;
  colorTransfer?: string;
  colorPrimaries?: string;
  colorSpace?: string;
  colorRange?: string;
  hdr: 'hlg' | 'pq' | null;
  duration: number | null;
  extradataHash?: string;
}

export interface AudioInfo {
  index: number;
  /** Position among the file's audio streams (0 = first audio stream). */
  audioIndex: number;
  codec: string;
  profile?: string;
  sampleRate: number;
  channels: number;
  sampleFmt?: string;
  bits: number;
  lossless: boolean;
  duration: number | null;
  extradataHash?: string;
}

export interface MediaInfo {
  path: string;
  formatName: string;
  duration: number | null;
  video: VideoInfo | null;
  audio: AudioInfo | null;
  audioStreams: number;
  isStill: boolean;
}

const LOSSLESS_AUDIO = /^(pcm_|flac$|alac$|wavpack$|ape$|tta$|truehd$|mlp$)/;
const STILL_FORMATS = /(^|,)(png_pipe|jpeg_pipe|webp_pipe|bmp_pipe|tiff_pipe|gif|image2|heif|jpegxl_pipe|qoi_pipe)(,|$)/;

const STANDARD_FPS: Array<[number, number]> = [
  [24000, 1001], [24, 1], [25, 1], [30000, 1001], [30, 1], [48, 1], [50, 1], [60000, 1001], [60, 1], [120, 1],
];

function ratio(s: string | undefined): number {
  if (!s) return 0;
  const [n, d] = s.split('/').map(Number);
  if (!d) return Number(n) || 0;
  return n / d;
}

export function snapFps(fps: number): { num: number; den: number; value: number } {
  if (!(fps > 0) || !Number.isFinite(fps)) return { num: 30, den: 1, value: 30 };
  let best: [number, number] | null = null;
  let bestErr = Infinity;
  for (const [n, d] of STANDARD_FPS) {
    const err = Math.abs(n / d - fps) / fps;
    if (err < bestErr) {
      bestErr = err;
      best = [n, d];
    }
  }
  if (best && bestErr < 0.04) return { num: best[0], den: best[1], value: best[0] / best[1] };
  const num = Math.round(fps * 1000);
  return { num, den: 1000, value: num / 1000 };
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

function bitDepthOf(pixFmt: string, raw: unknown): number {
  const r = num(raw);
  if (r && r > 0) return r;
  const m = /p(9|10|12|14|16)/.exec(pixFmt);
  return m ? Number(m[1]) : 8;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export function parseProbe(path: string, data: Json): MediaInfo {
  const streams: Json[] = Array.isArray(data.streams) ? data.streams : [];
  const format: Json = data.format ?? {};
  const formatName: string = format.format_name ?? '';
  const formatDuration = num(format.duration);

  const videoStream = streams.find(
    (s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic === 1) && s.codec_name,
  );
  const audioCandidates = streams.filter((s) => s.codec_type === 'audio');
  const decodable = audioCandidates.filter((s) => s.codec_name && s.codec_name !== 'none' && num(s.sample_rate));
  const audioStream = decodable.find((s) => s.disposition?.default === 1) ?? decodable[0];

  let video: VideoInfo | null = null;
  if (videoStream) {
    const width = num(videoStream.width) ?? 0;
    const height = num(videoStream.height) ?? 0;
    let rotation = 0;
    for (const sd of videoStream.side_data_list ?? []) {
      if (sd.side_data_type === 'Display Matrix' && num(sd.rotation) !== null) rotation = num(sd.rotation)!;
    }
    if (!rotation && videoStream.tags?.rotate) rotation = -Number(videoStream.tags.rotate) || 0;
    rotation = ((Math.round(rotation / 90) * 90) % 360 + 360) % 360;
    const swap = rotation === 90 || rotation === 270;
    const avg = ratio(videoStream.avg_frame_rate);
    const r = ratio(videoStream.r_frame_rate);
    const snapped = snapFps(avg > 0 && avg < 1000 ? avg : r);
    const transfer: string | undefined = videoStream.color_transfer;
    const pixFmt: string = videoStream.pix_fmt ?? 'yuv420p';
    video = {
      index: videoStream.index,
      codec: videoStream.codec_name,
      profile: videoStream.profile,
      codecTag: videoStream.codec_tag_string,
      width,
      height,
      displayWidth: swap ? height : width,
      displayHeight: swap ? width : height,
      rotation,
      pixFmt,
      bitDepth: bitDepthOf(pixFmt, videoStream.bits_per_raw_sample),
      fpsNum: snapped.num,
      fpsDen: snapped.den,
      fps: snapped.value,
      rFrameRate: videoStream.r_frame_rate ?? '',
      timeBase: videoStream.time_base ?? '',
      colorTransfer: transfer,
      colorPrimaries: videoStream.color_primaries,
      colorSpace: videoStream.color_space,
      colorRange: videoStream.color_range,
      hdr: transfer === 'arib-std-b67' ? 'hlg' : transfer === 'smpte2084' ? 'pq' : null,
      duration: num(videoStream.duration),
      extradataHash: videoStream.extradata_hash,
    };
  }

  let audio: AudioInfo | null = null;
  if (audioStream) {
    const codec: string = audioStream.codec_name;
    const lossless = LOSSLESS_AUDIO.test(codec);
    audio = {
      index: audioStream.index,
      audioIndex: audioCandidates.indexOf(audioStream),
      codec,
      profile: audioStream.profile,
      sampleRate: num(audioStream.sample_rate) ?? 48000,
      channels: num(audioStream.channels) ?? 2,
      sampleFmt: audioStream.sample_fmt,
      bits: num(audioStream.bits_per_raw_sample) || num(audioStream.bits_per_sample) || (lossless ? 16 : 0),
      lossless,
      duration: num(audioStream.duration),
      extradataHash: audioStream.extradata_hash,
    };
  }

  const isStill =
    !!video && (STILL_FORMATS.test(formatName) || (video.codec === 'mjpeg' && !audio && (formatDuration ?? 0) <= 0.05));

  return {
    path,
    formatName,
    duration: formatDuration,
    video,
    audio,
    audioStreams: audioCandidates.length,
    isStill,
  };
}

export async function probe(path: string): Promise<MediaInfo> {
  const { stdout } = await exec(
    'ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_data_hash', 'sha256', path],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  return parseProbe(path, JSON.parse(stdout));
}
