import type { DraftAsset } from '../state.ts';
import { fmtDuration, fmtPrecise, fmtSize } from './format.ts';

export function fpsLabel(fps: number): string {
  const rounded = Math.round(fps * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(2)} fps`;
}

function hdrLabel(hdr: string | undefined): string {
  if (!hdr) return '';
  return hdr === 'Dolby Vision' ? 'Dolby Vision HDR' : `HDR (${hdr})`;
}

function channelLabel(n: number | undefined): string {
  if (!n) return '';
  return n === 1 ? 'mono' : n === 2 ? 'stereo' : `${n} channels`;
}

function rateLabel(hz: number | undefined): string {
  if (!hz) return '';
  const k = hz / 1000;
  return `${Number.isInteger(k) ? k : k.toFixed(1)} kHz`;
}

function typeLabel(a: DraftAsset): string {
  const ext = /\.([A-Za-z0-9]{2,5})$/.exec(a.name)?.[1]?.toUpperCase();
  return ext ?? a.type.split('/')[1]?.toUpperCase() ?? '';
}

/** Megabits per second, from file size and length. */
export function bitrate(a: DraftAsset): number | undefined {
  const size = a.fileSize ?? a.size;
  if (!a.duration || a.duration < 0.5 || !size) return undefined;
  return (size * 8) / a.duration / 1e6;
}

/** Short facts for a list row. */
export function chips(a: DraftAsset): string[] {
  const out: string[] = [];
  const size = fmtSize(a.fileSize ?? a.size);
  if (a.kind === 'image') {
    if (a.width && a.height) out.push(`${a.width}×${a.height}`);
    out.push(typeLabel(a), size);
    return out.filter(Boolean);
  }
  if (a.duration) out.push(fmtDuration(a.duration));
  if (a.kind === 'video') {
    if (a.width && a.height) out.push(`${a.width}×${a.height}`);
    if (a.fps) out.push(fpsLabel(a.fps) + (a.constantFps === false ? ' (var.)' : ''));
    if (a.videoCodec) out.push(a.hdr ? `${a.videoCodec} · HDR` : a.videoCodec);
  } else {
    const fmt = [a.audioCodec ?? typeLabel(a), rateLabel(a.sampleRate)].filter(Boolean).join(' · ');
    if (fmt) out.push(fmt);
  }
  out.push(size);
  return out.filter(Boolean);
}

/** Everything known about the file, for the clip's detail sheet. */
export function details(a: DraftAsset): Array<[string, string]> {
  const rows: Array<[string, string]> = [['File', a.name]];
  const size = a.fileSize ?? a.size;
  rows.push(['Size', size >= 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(1)} MB` : fmtSize(size)]);
  if (a.kind === 'image' && a.fileSize && a.size !== a.fileSize && a.upload === 'done') {
    rows.push(['Uploaded as', `PNG, ${fmtSize(a.size)} (lossless, orientation applied)`]);
  }
  if (a.duration) rows.push(['Length', a.duration < 3600 ? fmtPrecise(a.duration) : fmtDuration(a.duration)]);
  if (a.width && a.height && a.kind !== 'audio') {
    const shape = a.width === a.height ? 'square' : a.width > a.height ? 'landscape' : 'portrait';
    rows.push(['Resolution', `${a.width} × ${a.height} (${shape})${a.rotation ? ', recorded sideways and shown upright' : ''}`]);
  }
  if (a.fps) rows.push(['Frame rate', `${fpsLabel(a.fps)}${a.constantFps === false ? ' (variable — the phone changed it during recording)' : ''}`]);
  if (a.videoCodec) rows.push(['Video', [a.videoCodec, a.tenBit ? '10-bit' : '', hdrLabel(a.hdr)].filter(Boolean).join(' · ')]);
  const mbps = bitrate(a);
  if (mbps && a.kind !== 'image') rows.push(['Average bitrate', `${mbps >= 10 ? mbps.toFixed(0) : mbps.toFixed(1)} Mbps`]);
  if (a.audioCodec || a.sampleRate) {
    const extra = a.audioTracks && a.audioTracks > 1 ? ` (+${a.audioTracks - 1} more audio track${a.audioTracks > 2 ? 's' : ''})` : '';
    rows.push(['Audio', [a.audioCodec, rateLabel(a.sampleRate), channelLabel(a.channels)].filter(Boolean).join(' · ') + extra]);
  } else if (a.kind === 'video' && a.videoCodec) {
    rows.push(['Audio', 'none']);
  }
  rows.push(['Type', typeLabel(a)]);
  return rows;
}
