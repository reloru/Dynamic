#!/usr/bin/env node
// End-to-end check against a running deployment (local `wrangler dev` or production):
// signs in, uploads generated media through the chunked upload API, renders a few jobs,
// downloads the results (with a Range request) and inspects them with ffprobe.
//
//   BASE=http://127.0.0.1:8787 CODE=... node scripts/e2e.mjs
//
// Needs ffmpeg/ffprobe on PATH.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = (process.env.BASE ?? 'http://127.0.0.1:8787').replace(/\/$/, '');
const CODE = process.env.CODE;
if (!CODE) throw new Error('Set CODE to the access code');
const dir = mkdtempSync(join(tmpdir(), 'dyn-e2e-'));
let cookie = '';

function ff(args) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
}

function probe(path) {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path]).toString());
}

async function api(path, init = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { 'x-dynamic': '1', cookie, ...(init.body && typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}), ...init.headers },
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  return res;
}

async function json(path, init) {
  const res = await api(path, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${path} → ${res.status} ${text}`);
  return JSON.parse(text);
}

async function upload(path, kind) {
  const size = statSync(path).size;
  const name = path.split('/').pop();
  const { assetId, uploadId, partSize } = await json('/api/uploads', { method: 'POST', body: JSON.stringify({ name, size, type: 'application/octet-stream' }) });
  const data = readFileSync(path);
  const parts = [];
  for (let n = 1, off = 0; off < size; n++, off += partSize) {
    const chunk = data.subarray(off, Math.min(size, off + partSize));
    parts.push(await json(`/api/uploads/${assetId}/${n}?uploadId=${encodeURIComponent(uploadId)}`, { method: 'PUT', body: chunk }));
  }
  await json(`/api/uploads/${assetId}/complete`, { method: 'POST', body: JSON.stringify({ uploadId, parts }) });
  return { id: assetId, name, kind, size };
}

async function render(label, project) {
  const t0 = Date.now();
  let status = await json('/api/jobs', { method: 'POST', body: JSON.stringify({ project }) });
  let last = '';
  while (!['done', 'error', 'cancelled'].includes(status.stage)) {
    await new Promise((r) => setTimeout(r, 1500));
    status = await json(`/api/jobs/${status.id}`);
    const line = `${status.stage} ${Math.round(status.progress * 100)}% ${status.message}`;
    if (line !== last) console.log(`  [${label}] ${line}`);
    last = line;
  }
  if (status.stage !== 'done') throw new Error(`${label}: ${status.stage} ${status.error ?? ''}`);
  const url = `/api/files/${status.id}/${encodeURIComponent(status.result.filename)}`;
  const ranged = await api(url, { headers: { range: 'bytes=0-99' } });
  if (ranged.status !== 206 || (await ranged.arrayBuffer()).byteLength !== 100) throw new Error(`${label}: range request failed (${ranged.status})`);
  if (project.output === 'video') {
    if (!status.result.poster) throw new Error(`${label}: no poster frame`);
    const poster = await api(`/api/files/${status.id}/poster.jpg`);
    if (poster.status !== 200 || !(poster.headers.get('content-type') ?? '').startsWith('image/jpeg')) throw new Error(`${label}: poster not served (${poster.status})`);
    await poster.arrayBuffer();
  }
  const conditional = await api(url, { headers: { range: 'bytes=0-9', 'if-none-match': ranged.headers.get('etag') ?? '"x"' } });
  if (conditional.status !== 206) throw new Error(`${label}: conditional range request returned ${conditional.status}`);
  await conditional.arrayBuffer();
  const full = await api(url);
  const out = join(dir, `${label}-${status.result.filename}`);
  writeFileSync(out, Buffer.from(await full.arrayBuffer()));
  const info = probe(out);
  console.log(`✓ ${label} in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${status.result.summary} (${status.result.size} bytes, ${status.result.duration.toFixed(2)}s)`);
  return { status, info };
}

const base = (output, assets, extra) => ({
  output,
  name: `e2e ${output}`,
  assets,
  clips: [],
  background: [],
  overlays: [],
  mix: { mode: 'mix', duck: false, normalize: false },
  video: { codec: 'auto', quality: 'max', resolution: 'auto', aspect: 'auto', fit: 'contain', fps: 'auto', hdr: 'auto', transition: 'none', transitionDuration: 0.5, fadeIn: 0, fadeOut: 0, lossless: true },
  audio: { format: 'auto', crossfade: 0, fadeIn: 0, fadeOut: 0, lossless: true },
  ...extra,
});

console.log(`E2E against ${BASE}`);
const health = await json('/api/health');
console.log('health', health);
const denied = await api('/api/jobs/aaaaaaaaaaaaaaaaaaaaaa');
if (denied.status !== 401) throw new Error(`expected 401 before sign-in, got ${denied.status}`);
const wrong = await api('/api/login', { method: 'POST', body: JSON.stringify({ code: 'nope' }) });
if (wrong.status !== 401) throw new Error(`wrong code should be rejected, got ${wrong.status}`);
await json('/api/login', { method: 'POST', body: JSON.stringify({ code: CODE }) });

const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];
ff(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=3', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=3', ...X264, '-c:a', 'aac', '-shortest', join(dir, 'a.mp4')]);
ff(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=2', '-f', 'lavfi', '-i', 'sine=f=660:r=48000:d=2', ...X264, '-c:a', 'aac', '-shortest', join(dir, 'b.mp4')]);
ff(['-f', 'lavfi', '-i', 'testsrc=s=720x1280:r=30:d=2', ...X264, join(dir, 'portrait.mp4')]);
ff(['-f', 'lavfi', '-i', 'sine=f=220:r=44100:d=40', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '192k', join(dir, 'music.mp3')]);
ff(['-f', 'lavfi', '-i', 'testsrc=s=1200x900:d=1', '-frames:v', '1', join(dir, 'photo.png')]);
// A larger file so the upload spans several 32 MiB parts.
ff(['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=12', '-f', 'lavfi', '-i', 'anoisesrc=d=12:r=48000', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(dir, 'big.mp4')]);
console.log(`big.mp4 is ${(statSync(join(dir, 'big.mp4')).size / 1024 / 1024).toFixed(0)} MB`);

const a = await upload(join(dir, 'a.mp4'), 'video');
const b = await upload(join(dir, 'b.mp4'), 'video');
const portrait = await upload(join(dir, 'portrait.mp4'), 'video');
const music = await upload(join(dir, 'music.mp3'), 'audio');
const photo = await upload(join(dir, 'photo.png'), 'image');
const big = await upload(join(dir, 'big.mp4'), 'video');
console.log('uploads done');
const rawRange = await api(`/api/uploads/${big.id}/file`, { headers: { range: 'bytes=0-1023' } });
if (rawRange.status !== 206 || (await rawRange.arrayBuffer()).byteLength !== 1024) throw new Error(`uploaded-file range request failed (${rawRange.status})`);
console.log('✓ uploaded files stream back with Range (for previews)');

const jobs = [];
jobs.push(render('lossless', base('video', [a, b], { clips: [{ assetId: a.id }, { assetId: a.id }] })).then(({ status }) => {
  if (!status.result.lossless) throw new Error('expected lossless join');
}));
jobs.push(
  render('mixed', base('video', [a, b, portrait, photo, music, big], {
    clips: [{ assetId: big.id, start: 2, end: 6 }, { assetId: portrait.id }, { assetId: photo.id, duration: 2 }, { assetId: b.id }],
    background: [{ assetId: music.id, volume: 0.4, fadeOut: 1 }],
    overlays: [{ assetId: photo.id, position: 'top-right', scale: 0.15, opacity: 0.8, margin: 0.03 }],
    video: { ...base('video', []).video, transition: 'fade', fit: 'blur' },
    mix: { mode: 'mix', duck: true, normalize: true },
  })).then(({ info }) => {
    const v = info.streams.find((s) => s.codec_type === 'video');
    if (v.width !== 1920 || v.height !== 1080) throw new Error(`unexpected size ${v.width}x${v.height}`);
  }),
);
jobs.push(render('audio', base('audio', [a, music], { clips: [{ assetId: a.id }, { assetId: music.id, end: 5 }], audio: { format: 'mp3', crossfade: 0.5, fadeIn: 0, fadeOut: 1, lossless: true } })));
jobs.push(render('picture+audio', base('video', [photo, music], { clips: [{ assetId: photo.id }], background: [{ assetId: music.id }] })).then(({ status }) => {
  if (Math.abs(status.result.duration - 40) > 0.3) throw new Error(`expected 40s, got ${status.result.duration}`);
}));
const results = await Promise.allSettled(jobs);
const failed = results.filter((r) => r.status === 'rejected');
for (const f of failed) console.error('✗', f.reason?.message ?? f.reason);
if (failed.length) process.exit(1);
console.log('All E2E checks passed');
