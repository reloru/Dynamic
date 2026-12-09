import { useState } from 'preact/hooks';
import { POSITIONS, type ImageOverlay, type Position } from '../../../shared/spec.ts';
import { ACCEPT, pickFiles } from '../lib/pick.ts';
import { addFiles, assetUrl, pruneAssets, updateDraft, type Draft, type Keyed } from '../state.ts';
import { Facts, reAddFile, Thumb, UploadStatus } from './Clips.tsx';
import { Section, Seconds, Sheet, Slider } from './controls.tsx';
import { Icon } from './icons.tsx';

const POSITION_LABEL: Record<Position, string> = {
  'top-left': 'Top left', top: 'Top', 'top-right': 'Top right',
  left: 'Left', center: 'Center', right: 'Right',
  'bottom-left': 'Bottom left', bottom: 'Bottom', 'bottom-right': 'Bottom right',
};

/** Frame shape for the placement preview: the chosen aspect, else the first visual clip. */
function frameAspect(d: Draft): number {
  const fixed: Record<string, number> = { '16:9': 16 / 9, '9:16': 9 / 16, '1:1': 1, '4:5': 0.8, '4:3': 4 / 3 };
  if (d.project.video.aspect !== 'auto') return fixed[d.project.video.aspect];
  for (const c of d.project.clips) {
    const a = d.assets[c.assetId];
    if (a?.width && a.height && a.kind !== 'audio') return c.rotate === 90 || c.rotate === 270 ? a.height / a.width : a.width / a.height;
  }
  return 16 / 9;
}

export function OverlaysSection({ draft, highlight }: { draft: Draft; highlight: boolean }) {
  const p = draft.project;
  const [editing, setEditing] = useState<string | null>(null);
  const current = p.overlays.find((o) => o.key === editing);
  return (
    <Section title="Picture on top" icon="layers" id="overlay">
      {p.overlays.length === 0 ? (
        <p class="muted empty">Put a logo, watermark or photo over the video. Transparent PNGs keep their transparency.</p>
      ) : (
        <ul class="clips">
          {p.overlays.map((o) => {
            const a = draft.assets[o.assetId];
            return (
              <li key={o.key} class="clip">
                <button class="clip-main" onClick={() => setEditing(o.key)}>
                  <Thumb asset={a} />
                  <span class="grow clip-text">
                    <strong class="ellipsis">{a?.name ?? 'Missing file'}</strong>
                    <span class="muted small">
                      {POSITION_LABEL[o.position]} · {Math.round(o.scale * 100)}% wide · {Math.round(o.opacity * 100)}% opacity
                      {o.start || o.end ? ' · timed' : ''}
                    </span>
                    {a && <Facts asset={a} />}
                    {a && <UploadStatus asset={a} onReAdd={() => reAddFile(a)} />}
                  </span>
                  <Icon name="sliders" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <button
        class={`btn add ${highlight && p.overlays.length === 0 ? 'pulse' : ''}`}
        onClick={() =>
          void pickFiles(ACCEPT.image).then((list) => {
            if (list.length) addFiles(list, 'overlays');
          })
        }
      >
        <Icon name="plus" /> Add a picture on top
      </button>
      {current && <OverlaySheet draft={draft} overlay={current} onClose={() => setEditing(null)} />}
    </Section>
  );
}

function OverlaySheet({ draft, overlay, onClose }: { draft: Draft; overlay: Keyed<ImageOverlay>; onClose: () => void }) {
  const asset = draft.assets[overlay.assetId];
  const src = assetUrl(draft, overlay.assetId) ?? asset?.thumb;
  const update = (patch: Partial<ImageOverlay>) =>
    updateDraft((d) => {
      const o = d.project.overlays.find((x) => x.key === overlay.key);
      if (!o) return;
      Object.assign(o, patch);
      for (const k of Object.keys(patch) as Array<keyof ImageOverlay>) if (patch[k] === undefined) delete o[k];
    });
  const aspect = frameAspect(draft);
  const imgAspect = asset?.width && asset.height ? asset.width / asset.height : 2;
  const m = overlay.margin * 100;
  const w = overlay.scale * 100;
  const h = (w / imgAspect) * aspect;
  const pos = overlay.position;
  const left = pos.endsWith('left') ? m : pos.endsWith('right') ? 100 - w - m : (100 - w) / 2;
  const top = pos.startsWith('top') ? m * aspect : pos.startsWith('bottom') ? 100 - h - m * aspect : (100 - h) / 2;
  const firstThumb = draft.project.clips.map((c) => draft.assets[c.assetId]).find((a) => a?.thumb && a.kind !== 'audio')?.thumb;

  return (
    <Sheet title="Picture on top" onClose={onClose}>
      <div class="frame-preview" style={{ aspectRatio: String(aspect), width: `min(100%, ${(40 * aspect).toFixed(2)}vh)` }}>
        {firstThumb && <img class="frame-bg" src={firstThumb} alt="" />}
        {src && <img class="frame-ov" src={src} alt="" style={{ left: `${left}%`, top: `${top}%`, width: `${w}%`, opacity: overlay.opacity }} />}
      </div>
      <div class="group">
        <h4>Position</h4>
        <div class="pos-grid" role="radiogroup" aria-label="Position">
          {POSITIONS.map((p) => (
            <button key={p} role="radio" aria-checked={p === overlay.position} aria-label={POSITION_LABEL[p]} class={p === overlay.position ? 'on' : ''} onClick={() => update({ position: p })}>
              <span />
            </button>
          ))}
        </div>
      </div>
      <div class="group">
        <Slider label="Size" value={overlay.scale} min={0.02} max={1} step={0.01} format={(v) => `${Math.round(v * 100)}% of width`} onChange={(scale) => update({ scale })} />
        <Slider label="Opacity" value={overlay.opacity} min={0.05} max={1} step={0.05} format={(v) => `${Math.round(v * 100)}%`} onChange={(opacity) => update({ opacity })} />
        <Slider label="Edge gap" value={overlay.margin} min={0} max={0.2} step={0.005} format={(v) => `${(v * 100).toFixed(1)}%`} onChange={(margin) => update({ margin })} />
      </div>
      <div class="group">
        <h4>When</h4>
        <div class="row">
          <Seconds label="From" value={overlay.start} onChange={(v) => update({ start: v })} max={86400} placeholder="start" />
          <Seconds label="Until" value={overlay.end} onChange={(v) => update({ end: v })} max={86400} placeholder="end" />
        </div>
      </div>
      <div class="row sheet-actions">
        <button
          class="btn danger"
          onClick={() => {
            updateDraft((d) => {
              d.project.overlays = d.project.overlays.filter((x) => x.key !== overlay.key);
            });
            pruneAssets();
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
