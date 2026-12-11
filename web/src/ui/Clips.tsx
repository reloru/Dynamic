import { useRef, useState } from 'preact/hooks';
import type { Clip } from '../../../shared/spec.ts';
import { chips, details } from '../lib/facts.ts';
import { fmtDuration, fmtPrecise, fmtSize, uid } from '../lib/format.ts';
import { ACCEPT, pickFiles } from '../lib/pick.ts';
import { addFiles, assetUrl, clipDuration, files, inspectAsset, pruneAssets, retryUpload, timeline, updateDraft, type Draft, type DraftAsset, type Keyed } from '../state.ts';
import { objectUrl } from '../lib/media.ts';
import { Section, Seconds, Segmented, Sheet, Slider, Toggle } from './controls.tsx';
import { Icon, kindIcon } from './icons.tsx';

export function UploadStatus({ asset, onReAdd }: { asset: DraftAsset; onReAdd: () => void }) {
  if (asset.upload === 'done') return null;
  if (asset.upload === 'missing')
    return (
      <button class="status warn" onClick={onReAdd}>
        <Icon name="refresh" size={14} /> Re-add this file to upload it
      </button>
    );
  if (asset.upload === 'error')
    return (
      <button class="status bad" onClick={() => retryUpload(asset.id)} title={asset.error}>
        <Icon name="alert" size={14} /> {asset.error ? `${asset.error} — ` : ''}tap to retry
      </button>
    );
  const pct = Math.round(asset.progress * 100);
  return (
    <span class="status">
      <span class="bar">
        <span style={{ width: `${pct}%` }} />
      </span>
      <span class="small muted">{asset.upload === 'preparing' ? 'Preparing…' : asset.upload === 'pending' ? 'Waiting to upload' : `Uploading ${pct}% of ${fmtSize(asset.size)}`}</span>
    </span>
  );
}

export function Thumb({ asset }: { asset: DraftAsset | undefined }) {
  return (
    <span class={`thumb ${asset?.kind ?? ''}`}>
      {asset?.thumb ? <img src={asset.thumb} alt="" /> : <Icon name={kindIcon(asset?.kind ?? 'video')} size={22} />}
    </span>
  );
}

/** What the user changed on this clip, e.g. "Uses 0:03.0–0:15.0 · vol 80%". Empty when untouched. */
function clipEdits(d: Draft, c: Clip, share: number): string {
  const a = d.assets[c.assetId];
  if (!a) return '';
  const parts: string[] = [];
  if (a.kind === 'image') {
    const dur = clipDuration(d, c, share);
    parts.push(c.duration ? `On screen ${fmtDuration(dur)}` : `On screen ${fmtDuration(dur)} (auto)`);
  } else if (c.start || c.end !== undefined) {
    parts.push(`Uses ${fmtPrecise(c.start ?? 0)}–${fmtPrecise(c.end ?? a.duration ?? 0)}`);
  }
  if (c.muted) parts.push('muted');
  else if ((c.volume ?? 1) !== 1) parts.push(`vol ${Math.round((c.volume ?? 1) * 100)}%`);
  if (c.rotate) parts.push(`rotated ${c.rotate}°`);
  return parts.join(' · ');
}

export function Facts({ asset }: { asset: DraftAsset }) {
  return (
    <span class="facts">
      {chips(asset).map((t) => (
        <span key={t}>{t}</span>
      ))}
    </span>
  );
}

export function FileDetails({ asset }: { asset: DraftAsset }) {
  return (
    <div class="group">
      <h4>File details</h4>
      <dl class="details">
        {details(asset).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {asset.kind !== 'audio' && (
        <p class="muted small">
          Picked from Photos? Open the original in the Photos app and swipe up (or tap ⓘ) to see its size and resolution. If the size or
          resolution here is lower, iOS handed over a compressed copy — pick it from Files instead.
        </p>
      )}
    </div>
  );
}

function moveClip(from: number, to: number) {
  if (from === to) return;
  updateDraft((d) => {
    const [item] = d.project.clips.splice(from, 1);
    d.project.clips.splice(to, 0, item);
  });
}

function removeClip(key: string) {
  updateDraft((d) => {
    d.project.clips = d.project.clips.filter((c) => c.key !== key);
  });
  pruneAssets();
}

export function reAddFile(asset: DraftAsset) {
  void pickFiles(asset.kind === 'image' ? ACCEPT.image : asset.kind === 'audio' ? ACCEPT.audioish : ACCEPT.video, false).then((list) => {
    const file = list[0];
    if (!file) return;
    if (file.size !== asset.size && asset.kind !== 'image') {
      if (!confirm(`That file is a different size from “${asset.name}”. Use it anyway?`)) return;
    }
    files.set(asset.id, { file, url: objectUrl(file) });
    updateDraft((d) => {
      const a = d.assets[asset.id];
      if (a) Object.assign(a, { upload: 'pending', progress: 0, error: undefined, name: file.name, size: file.size, fileSize: file.size, fingerprint: `${file.name}|${file.size}|${file.lastModified}` });
    });
    retryUpload(asset.id);
    void inspectAsset(asset.id, true);
  });
}

export function ClipsSection({ draft }: { draft: Draft }) {
  const p = draft.project;
  const { imageShare, total, unknown } = timeline(draft);
  const [editing, setEditing] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ from: number; over: number; dy: number } | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const accept = p.output === 'audio' ? ACCEPT.audioish : ACCEPT.any;

  const startDrag = (e: PointerEvent, index: number) => {
    const list = listRef.current;
    if (!list) return;
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    const rects = Array.from(list.children).map((el) => el.getBoundingClientRect());
    const startY = e.clientY;
    let over = index;
    const move = (ev: PointerEvent) => {
      const dy = ev.clientY - startY;
      const center = rects[index].top + rects[index].height / 2 + dy;
      over = rects.findIndex((r) => center < r.bottom);
      if (over === -1) over = rects.length - 1;
      setDrag({ from: index, over, dy });
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      setDrag(null);
      moveClip(index, over);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
    setDrag({ from: index, over: index, dy: 0 });
  };

  const editingClip = p.clips.find((c) => c.key === editing);

  return (
    <Section
      title={p.output === 'video' ? 'Clips & pictures' : 'Audio clips'}
      icon="stack"
      right={p.clips.length ? <span class="muted small">{unknown ? '≈ ' : ''}{fmtDuration(total)}</span> : null}
    >
      {p.clips.length === 0 ? (
        <p class="muted empty">
          {p.output === 'video' ? 'Add videos and photos. They play in the order shown.' : 'Add songs, recordings or videos. Their sound plays in order.'}
        </p>
      ) : (
        <ol class="clips" ref={listRef}>
          {p.clips.map((c, i) => {
            const a = draft.assets[c.assetId];
            let style = {};
            if (drag) {
              if (i === drag.from) style = { transform: `translateY(${drag.dy}px)`, zIndex: 2 };
              else if (drag.from < i && i <= drag.over) style = { transform: 'translateY(calc(-100% - 8px))' };
              else if (drag.over <= i && i < drag.from) style = { transform: 'translateY(calc(100% + 8px))' };
            }
            return (
              <li key={c.key} class={`clip ${drag?.from === i ? 'dragging' : ''}`} style={style}>
                <span class="grip" aria-label="Drag to reorder" onPointerDown={(e) => startDrag(e as PointerEvent, i)}>
                  <Icon name="grip" />
                </span>
                <button class="clip-main" onClick={() => setEditing(c.key)}>
                  <Thumb asset={a} />
                  <span class="grow clip-text">
                    <strong class="ellipsis">
                      <span class="index">{i + 1}</span> {a?.name ?? 'Missing file'}
                    </strong>
                    {clipEdits(draft, c, imageShare) && <span class="small edits ellipsis">{clipEdits(draft, c, imageShare)}</span>}
                    {a && <Facts asset={a} />}
                    {a && <UploadStatus asset={a} onReAdd={() => reAddFile(a)} />}
                  </span>
                </button>
                <span class="clip-actions">
                  <button class="icon-btn subtle" aria-label="Move up" disabled={i === 0} onClick={() => moveClip(i, i - 1)}>
                    <Icon name="up" size={18} />
                  </button>
                  <button class="icon-btn subtle" aria-label="Move down" disabled={i === p.clips.length - 1} onClick={() => moveClip(i, i + 1)}>
                    <Icon name="down" size={18} />
                  </button>
                </span>
              </li>
            );
          })}
        </ol>
      )}
      <button
        class="btn add"
        onClick={() =>
          void pickFiles(accept).then((list) => {
            if (list.length) addFiles(list, 'clips');
          })
        }
      >
        <Icon name="plus" /> {p.output === 'video' ? 'Add videos or photos' : 'Add audio or video'}
      </button>
      {editingClip && <ClipSheet draft={draft} clip={editingClip} onClose={() => setEditing(null)} />}
    </Section>
  );
}

function ClipSheet({ draft, clip, onClose }: { draft: Draft; clip: Keyed<Clip>; onClose: () => void }) {
  const asset = draft.assets[clip.assetId];
  const src = assetUrl(draft, clip.assetId);
  const mediaRef = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const isVideoOut = draft.project.output === 'video';
  const update = (patch: Partial<Clip>) =>
    updateDraft((d) => {
      const c = d.project.clips.find((x) => x.key === clip.key);
      if (!c) return;
      Object.assign(c, patch);
      for (const k of Object.keys(patch) as Array<keyof Clip>) if (patch[k] === undefined) delete c[k];
    });
  if (!asset) return null;
  const full = asset.duration ?? 0;
  const start = clip.start ?? 0;
  const end = clip.end ?? full;
  const now = () => mediaRef.current?.currentTime ?? 0;
  const seek = (t: number) => {
    if (mediaRef.current) mediaRef.current.currentTime = t;
  };

  return (
    <Sheet title={asset.name} onClose={onClose}>
      {src && asset.kind === 'video' && <video ref={mediaRef} class="preview" src={src} controls playsInline preload="metadata" />}
      {src && asset.kind === 'audio' && <audio ref={mediaRef} class="preview-audio" src={src} controls preload="metadata" />}
      {asset.kind === 'image' && (src || asset.thumb) && <img class="preview" src={src ?? asset.thumb} alt="" />}
      {!src && asset.kind !== 'image' && <p class="muted small">This file isn’t loaded on this device yet, so there’s no preview. You can still trim by typing times.</p>}

      {asset.kind !== 'image' ? (
        <div class="group">
          <h4>Trim</h4>
          {full > 0 ? (
            <>
              <Slider label="Start" value={start} min={0} max={full} step={0.05} format={fmtPrecise} onChange={(v) => { update({ start: Math.min(v, end - 0.1) || undefined }); seek(v); }} />
              <Slider label="End" value={end} min={0} max={full} step={0.05} format={fmtPrecise} onChange={(v) => { update({ end: v >= full - 0.01 ? undefined : Math.max(v, start + 0.1) }); seek(v); }} />
            </>
          ) : (
            <div class="row">
              <Seconds label="Start at" value={clip.start} onChange={(v) => update({ start: v })} max={86400} />
              <Seconds label="End at" value={clip.end} onChange={(v) => update({ end: v })} max={86400} placeholder="end" />
            </div>
          )}
          {src && (
            <div class="row">
              <button class="btn small" onClick={() => update({ start: Math.min(now(), end - 0.1) || undefined })}>Start here</button>
              <button class="btn small" onClick={() => update({ end: now() >= full - 0.01 ? undefined : Math.max(now(), start + 0.1) })}>End here</button>
              <button class="btn small ghost" onClick={() => update({ start: undefined, end: undefined })}>Reset</button>
            </div>
          )}
          <p class="muted small">Keeps {fmtPrecise(Math.max(0, end - start))} of {fmtPrecise(full)}. Trimming re-encodes this video at maximum quality.</p>
        </div>
      ) : (
        <div class="group">
          <h4>On screen for</h4>
          <Seconds label="Seconds" value={clip.duration} onChange={(v) => update({ duration: v ?? 0 })} min={0} max={3600} placeholder="auto" />
          <p class="muted small">Leave empty to match the background audio, or 5 s when there is none.</p>
        </div>
      )}

      {asset.kind !== 'image' && (
        <div class="group">
          <h4>Sound</h4>
          <Toggle label="Mute this clip" checked={!!clip.muted} onChange={(v) => update({ muted: v || undefined })} />
          {!clip.muted && <Slider label="Volume" value={clip.volume ?? 1} min={0} max={2} step={0.05} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => update({ volume: v === 1 ? undefined : v })} />}
        </div>
      )}

      {isVideoOut && asset.kind !== 'audio' && (
        <div class="group">
          <h4>Rotate</h4>
          <Segmented
            label="Rotation"
            value={String(clip.rotate ?? 0)}
            options={[['0', 'None'], ['90', '90° ↻'], ['180', '180°'], ['270', '90° ↺']]}
            onChange={(v) => update({ rotate: v === '0' ? undefined : (Number(v) as 90 | 180 | 270) })}
          />
        </div>
      )}

      <FileDetails asset={asset} />

      <div class="row sheet-actions">
        <button
          class="btn ghost"
          onClick={() =>
            updateDraft((d) => {
              const i = d.project.clips.findIndex((x) => x.key === clip.key);
              if (i >= 0) d.project.clips.splice(i + 1, 0, { ...structuredClone(d.project.clips[i]), key: uid() });
            })
          }
        >
          Duplicate
        </button>
        <button
          class="btn danger"
          onClick={() => {
            removeClip(clip.key);
            onClose();
          }}
        >
          <Icon name="trash" size={18} /> Remove
        </button>
        <span class="grow" />
        <button class="btn primary" onClick={onClose}>
          Done
        </button>
      </div>
    </Sheet>
  );
}
