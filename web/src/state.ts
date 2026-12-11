import { useEffect, useReducer } from 'preact/hooks';
import {
  defaultAudioSettings,
  defaultMixSettings,
  defaultVideoSettings,
  isTerminal,
  type BackgroundAudio,
  type Clip,
  type ImageOverlay,
  type JobStatus,
  type MediaKind,
  type Project,
} from '../../shared/spec.ts';
import { api, ApiError, fingerprint, uploadFile } from './lib/api.ts';
import { kv } from './lib/db.ts';
import { uid } from './lib/format.ts';
import { inspect, kindOf, normalizeImage, objectUrl } from './lib/media.ts';

export type UploadState = 'pending' | 'preparing' | 'uploading' | 'done' | 'error' | 'missing';

export interface DraftAsset {
  id: string;
  name: string;
  kind: MediaKind;
  size: number;
  type: string;
  fingerprint: string;
  thumb?: string;
  duration?: number;
  width?: number;
  height?: number;
  /** Size of the file as picked (pictures are uploaded re-encoded as PNG, so `size` can differ). */
  fileSize?: number;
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
  remoteId?: string;
  upload: UploadState;
  progress: number;
  error?: string;
}

export type Keyed<T> = T & { key: string };

export interface DraftProject extends Omit<Project, 'clips' | 'background' | 'overlays' | 'assets'> {
  clips: Keyed<Clip>[];
  background: Keyed<BackgroundAudio>[];
  overlays: Keyed<ImageOverlay>[];
}

export type Recipe = 'stitch-video' | 'stitch-audio' | 'extract-audio' | 'picture-audio' | 'music-video' | 'overlay-video';

export interface Draft {
  project: DraftProject;
  assets: Record<string, DraftAsset>;
  updatedAt: number;
  recipe?: Recipe;
}

export interface HistoryEntry {
  id: string;
  name: string;
  output: 'video' | 'audio';
  createdAt: number;
  status?: JobStatus;
}

export type Route = { name: 'home' } | { name: 'edit' } | { name: 'job'; id: string };

interface AppState {
  draft: Draft;
  history: HistoryEntry[];
  route: Route;
  authed: boolean | null;
  configured: boolean;
  toast: string | null;
  /** Set when a new app version is downloaded and waiting; calling it reloads into it. */
  updateReady: (() => void) | null;
}

function emptyDraft(output: 'video' | 'audio' = 'video'): Draft {
  return {
    project: {
      output,
      name: '',
      clips: [],
      background: [],
      overlays: [],
      mix: defaultMixSettings(),
      video: defaultVideoSettings(),
      audio: defaultAudioSettings(),
    },
    assets: {},
    updatedAt: Date.now(),
  };
}

function parseRoute(): Route {
  const h = location.hash.replace(/^#\/?/, '');
  if (h === 'edit') return { name: 'edit' };
  const m = /^job\/([A-Za-z0-9]{22})$/.exec(h);
  if (m) return { name: 'job', id: m[1] };
  return { name: 'home' };
}

// ---------------------------------------------------------------------------
// Store

let state: AppState = {
  draft: emptyDraft(),
  history: [],
  route: parseRoute(),
  authed: null,
  configured: true,
  toast: null,
  updateReady: null,
};
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function getState(): AppState {
  return state;
}

function setState(patch: Partial<AppState>) {
  state = { ...state, ...patch };
  emit();
}

export function useApp(): AppState {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    const listener = () => force(undefined);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return state;
}

/** Runtime-only data that can't be persisted: the picked File and its preview URL. */
export const files = new Map<string, { file: File; url: string }>();

let saveTimer: ReturnType<typeof setTimeout> | undefined;

export function updateDraft(fn: (d: Draft) => void) {
  const next: Draft = structuredClone(state.draft);
  fn(next);
  next.updatedAt = Date.now();
  setState({ draft: next });
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void kv.set('draft', state.draft), 400);
}

export function navigate(route: Route) {
  const hash = route.name === 'home' ? '#/' : route.name === 'edit' ? '#/edit' : `#/job/${route.id}`;
  if (location.hash !== hash) location.hash = hash;
  setState({ route });
  window.scrollTo(0, 0);
}

export function setUpdateReady(apply: () => void) {
  setState({ updateReady: apply });
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(message: string) {
  clearTimeout(toastTimer);
  setState({ toast: message });
  toastTimer = setTimeout(() => setState({ toast: null }), 4500);
}

// ---------------------------------------------------------------------------
// Draft actions

export function hasContent(d: Draft): boolean {
  return d.project.clips.length + d.project.background.length + d.project.overlays.length > 0;
}

export function newDraft(output: 'video' | 'audio', recipe?: Recipe) {
  for (const { url } of files.values()) URL.revokeObjectURL(url);
  files.clear();
  const d = emptyDraft(output);
  d.recipe = recipe;
  setState({ draft: d });
  void kv.set('draft', d);
}

export type AddTarget = 'clips' | 'background' | 'overlays';

export function addFiles(list: FileList | File[], target: AddTarget): number {
  const project = state.draft.project;
  let added = 0;
  const skipped: string[] = [];
  updateDraft((d) => {
    for (const file of Array.from(list)) {
      const kind = kindOf(file);
      const ok =
        kind &&
        (target === 'overlays' ? kind === 'image' : target === 'background' ? kind !== 'image' : !(project.output === 'audio' && kind === 'image'));
      if (!kind || !ok) {
        skipped.push(file.name);
        continue;
      }
      const fp = fingerprint(file);
      let asset = Object.values(d.assets).find((a) => a.fingerprint === fp);
      if (!asset) {
        asset = { id: uid(), name: file.name, kind, size: file.size, fileSize: file.size, type: file.type, fingerprint: fp, upload: 'pending', progress: 0 };
        d.assets[asset.id] = asset;
      } else if (asset.upload === 'missing' || asset.upload === 'error') {
        asset.upload = 'pending';
        asset.error = undefined;
      }
      if (!files.has(asset.id)) files.set(asset.id, { file, url: objectUrl(file) });
      const key = uid();
      if (target === 'clips') d.project.clips.push({ key, assetId: asset.id, ...(kind === 'image' ? { duration: 0 } : {}) });
      else if (target === 'background') d.project.background.push({ key, assetId: asset.id, volume: 1, loop: false, offset: 0, fadeIn: 0, fadeOut: 0 });
      else d.project.overlays.push({ key, assetId: asset.id, position: 'bottom-right', scale: 0.2, opacity: 1, margin: 0.03 });
      added++;
      if (!d.project.name) d.project.name = file.name.replace(/\.[^.]+$/, '');
    }
  });
  if (skipped.length) {
    const what = target === 'overlays' ? 'pictures' : target === 'background' ? 'audio or video files' : project.output === 'audio' ? 'audio or video files' : 'videos, pictures or audio';
    toast(`Skipped ${skipped.length === 1 ? `“${skipped[0]}”` : `${skipped.length} files`} — this spot takes ${what}.`);
  }
  for (const a of Object.values(state.draft.assets)) {
    if (!a.duration && !a.thumb && files.has(a.id)) void inspectAsset(a.id);
  }
  void pumpUploads();
  return added;
}

const inspecting = new Set<string>();
export async function inspectAsset(id: string, force = false) {
  if (inspecting.has(id) && !force) return;
  inspecting.add(id);
  const entry = files.get(id);
  const asset = state.draft.assets[id];
  if (!entry || !asset) return;
  const info = await inspect(entry.file, asset.kind, entry.url);
  updateDraft((d) => {
    const a = d.assets[id];
    if (a) Object.assign(a, info);
  });
}

function patchAsset(id: string, patch: Partial<DraftAsset>) {
  updateDraft((d) => {
    const a = d.assets[id];
    if (a) Object.assign(a, patch);
  });
}

let pumping = false;
async function pumpUploads() {
  if (pumping) return;
  pumping = true;
  try {
    for (;;) {
      const next = Object.values(state.draft.assets).find((a) => a.upload === 'pending' && files.has(a.id) && isReferenced(a.id));
      if (!next) break;
      const { file } = files.get(next.id)!;
      try {
        let toSend = file;
        if (next.kind === 'image') {
          patchAsset(next.id, { upload: 'preparing', progress: 0 });
          toSend = await normalizeImage(file);
        }
        patchAsset(next.id, { upload: 'uploading', progress: 0 });
        let last = 0;
        const remoteId = await uploadFile(toSend, next.fingerprint + (toSend !== file ? '|png' : ''), (p) => {
          if (p - last > 0.01 || p === 1) {
            last = p;
            patchAsset(next.id, { progress: p });
          }
        });
        patchAsset(next.id, { upload: 'done', progress: 1, remoteId, size: toSend.size });
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) {
          patchAsset(next.id, { upload: 'pending', progress: 0 });
          break;
        }
        patchAsset(next.id, { upload: 'error', error: e instanceof Error ? e.message : String(e) });
      }
    }
  } finally {
    pumping = false;
  }
}

export function retryUpload(id: string) {
  patchAsset(id, { upload: 'pending', error: undefined, progress: 0 });
  void pumpUploads();
}

function isReferenced(id: string): boolean {
  const p = state.draft.project;
  return p.clips.some((c) => c.assetId === id) || p.background.some((b) => b.assetId === id) || p.overlays.some((o) => o.assetId === id);
}

/** Drops assets that nothing refers to any more. */
export function pruneAssets() {
  updateDraft((d) => {
    const used = new Set([...d.project.clips, ...d.project.background, ...d.project.overlays].map((x) => x.assetId));
    for (const id of Object.keys(d.assets)) {
      if (!used.has(id)) {
        delete d.assets[id];
        const f = files.get(id);
        if (f) URL.revokeObjectURL(f.url);
        files.delete(id);
      }
    }
  });
}

export function uploadSummary(d: Draft): { pending: number; failed: number; missing: number; progress: number } {
  const used = new Set([...d.project.clips, ...d.project.background, ...d.project.overlays].map((x) => x.assetId));
  let total = 0;
  let done = 0;
  let pending = 0;
  let failed = 0;
  let missing = 0;
  for (const a of Object.values(d.assets)) {
    if (!used.has(a.id)) continue;
    total += a.size;
    done += a.size * (a.upload === 'done' ? 1 : a.progress);
    if (a.upload === 'error') failed++;
    else if (a.upload === 'missing') missing++;
    else if (a.upload !== 'done') pending++;
  }
  return { pending, failed, missing, progress: total ? done / total : 1 };
}

// ---------------------------------------------------------------------------
// Durations (for display only — the server computes the real timeline)

export function clipDuration(d: Draft, c: Clip, imageShare: number): number {
  const a = d.assets[c.assetId];
  if (!a) return 0;
  if (a.kind === 'image') return c.duration && c.duration > 0 ? c.duration : imageShare;
  const full = a.duration ?? 0;
  const end = Math.min(c.end ?? full, full || Infinity);
  return Math.max(0, end - (c.start ?? 0));
}

export function backgroundLength(d: Draft): number {
  let max = 0;
  for (const b of d.project.background) {
    const full = d.assets[b.assetId]?.duration ?? 0;
    const end = Math.min(b.end ?? full, full);
    max = Math.max(max, (b.offset ?? 0) + Math.max(0, end - (b.start ?? 0)));
  }
  return max;
}

export function timeline(d: Draft): { total: number; imageShare: number; unknown: boolean } {
  const p = d.project;
  const autoImages = p.clips.filter((c) => d.assets[c.assetId]?.kind === 'image' && !(c.duration && c.duration > 0)).length;
  const fixed = p.clips
    .filter((c) => !(d.assets[c.assetId]?.kind === 'image' && !(c.duration && c.duration > 0)))
    .reduce((t, c) => t + clipDuration(d, c, 0), 0);
  const trans = p.output === 'video' && p.video.transition !== 'none' && p.clips.length > 1 ? p.video.transitionDuration : p.output === 'audio' && p.clips.length > 1 ? p.audio.crossfade : 0;
  let imageShare = 5;
  const bg = backgroundLength(d);
  if (autoImages && bg > 0) imageShare = Math.max(1, (bg - fixed + trans * (p.clips.length - 1)) / autoImages);
  const total = fixed + autoImages * imageShare - trans * Math.max(0, p.clips.length - 1);
  const unknown = p.clips.some((c) => {
    const a = d.assets[c.assetId];
    return a && a.kind !== 'image' && !a.duration;
  });
  return { total: Math.max(0, total), imageShare, unknown };
}

// ---------------------------------------------------------------------------
// Rendering & history

/** Playable URL for an asset: the picked file if it is still in memory, else the uploaded copy. */
export function assetUrl(d: Draft, id: string): string | undefined {
  const local = files.get(id);
  if (local) return local.url;
  const a = d.assets[id];
  return a?.remoteId && a.upload === 'done' ? `/api/uploads/${a.remoteId}/file` : undefined;
}

export function buildProject(d: Draft): Project {
  const p = d.project;
  const used = [...p.clips, ...p.background, ...p.overlays].map((x) => x.assetId);
  const map = new Map<string, string>();
  for (const id of new Set(used)) {
    const a = d.assets[id];
    if (!a?.remoteId || a.upload !== 'done') throw new Error(`“${a?.name ?? 'A file'}” hasn’t finished uploading.`);
    map.set(id, a.remoteId);
  }
  const strip = <T extends { key: string; assetId: string }>(x: T) => {
    const { key: _key, ...rest } = x;
    void _key;
    return { ...rest, assetId: map.get(x.assetId)! };
  };
  return {
    ...p,
    assets: [...map.entries()].map(([local, remote]) => {
      const a = d.assets[local];
      return { id: remote, name: a.name, kind: a.kind, size: a.size };
    }),
    clips: p.clips.map(strip),
    background: p.background.map(strip),
    overlays: p.overlays.map(strip),
  };
}

async function saveHistory(history: HistoryEntry[]) {
  setState({ history });
  await kv.set('history', history.slice(0, 40));
}

export async function startRender(): Promise<void> {
  const project = buildProject(state.draft);
  const status = await api.createJob(project);
  await saveHistory([{ id: status.id, name: status.name, output: status.output, createdAt: status.createdAt, status }, ...state.history]);
  navigate({ name: 'job', id: status.id });
}

export async function recordStatus(status: JobStatus) {
  const history = state.history.map((h) => (h.id === status.id ? { ...h, status } : h));
  if (!history.some((h) => h.id === status.id)) history.unshift({ id: status.id, name: status.name, output: status.output, createdAt: status.createdAt, status });
  await saveHistory(history);
}

export async function forgetJob(id: string) {
  await saveHistory(state.history.filter((h) => h.id !== id));
}

export function activeJobs(): HistoryEntry[] {
  return state.history.filter((h) => !h.status || !isTerminal(h.status.stage));
}

// ---------------------------------------------------------------------------
// Boot

export async function boot() {
  window.addEventListener('hashchange', () => setState({ route: parseRoute() }));
  window.addEventListener('dynamic:signed-out', () => setState({ authed: false }));
  const [draft, history] = await Promise.all([kv.get<Draft>('draft'), kv.get<HistoryEntry[]>('history')]);
  if (draft?.project) {
    for (const a of Object.values(draft.assets)) {
      if (a.upload !== 'done') {
        a.upload = 'missing';
        a.progress = 0;
      }
    }
    setState({ draft });
  }
  if (history) setState({ history });
  await checkSession();
}

export async function checkSession() {
  try {
    const s = await api.session();
    setState({ authed: s.authed, configured: s.configured });
    if (s.authed) void pumpUploads();
  } catch {
    // Offline: let the app open; requests will show their own errors.
    setState({ authed: true });
  }
}

export async function signIn(code: string) {
  await api.login(code);
  setState({ authed: true });
  void pumpUploads();
}
