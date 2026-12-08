import { useRef, useState } from 'preact/hooks';
import type { BackgroundAudio } from '../../../shared/spec.ts';
import { fmtDuration, fmtPrecise } from '../lib/format.ts';
import { ACCEPT, pickFiles } from '../lib/pick.ts';
import { addFiles, files, pruneAssets, updateDraft, type Draft, type Keyed } from '../state.ts';
import { reAddFile, Thumb, UploadStatus } from './Clips.tsx';
import { Section, Seconds, Segmented, Sheet, Slider, Toggle } from './controls.tsx';
import { Icon } from './icons.tsx';

function trackMeta(d: Draft, t: BackgroundAudio): string {
  const a = d.assets[t.assetId];
  const parts: string[] = [];
  if (a?.duration) parts.push(fmtDuration(Math.min(t.end ?? a.duration, a.duration) - (t.start ?? 0)));
  if (t.offset) parts.push(`starts at ${fmtPrecise(t.offset)}`);
  if (t.loop) parts.push('loops');
  parts.push(`vol ${Math.round((t.volume ?? 1) * 100)}%`);
  if (t.fadeIn || t.fadeOut) parts.push('fades');
  return parts.join(' · ');
}

export function SoundSection({ draft, highlight }: { draft: Draft; highlight: boolean }) {
  const p = draft.project;
  const [editing, setEditing] = useState<string | null>(null);
  const editingTrack = p.background.find((t) => t.key === editing);
  const setMix = (patch: Partial<Draft['project']['mix']>) => updateDraft((d) => Object.assign(d.project.mix, patch));

  return (
    <Section title={p.output === 'video' ? 'Music & voice-over' : 'Mix in more audio'} icon="music" id="sound">
      {p.background.length === 0 && (
        <p class="muted empty">
          {p.output === 'video' ? 'Play a song or recording over the whole video.' : 'Lay music under a recording, or blend two tracks.'}
        </p>
      )}
      {p.background.length > 0 && (
        <ul class="clips">
          {p.background.map((t) => {
            const a = draft.assets[t.assetId];
            return (
              <li key={t.key} class="clip">
                <button class="clip-main" onClick={() => setEditing(t.key)}>
                  <Thumb asset={a} />
                  <span class="grow clip-text">
                    <strong class="ellipsis">{a?.name ?? 'Missing file'}</strong>
                    <span class="muted small ellipsis">{trackMeta(draft, t)}</span>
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
        class={`btn add ${highlight && p.background.length === 0 ? 'pulse' : ''}`}
        onClick={() =>
          void pickFiles(ACCEPT.audioish).then((list) => {
            if (list.length) addFiles(list, 'background');
          })
        }
      >
        <Icon name="plus" /> Add music or recording
      </button>

      {(p.background.length > 0 || p.clips.length > 0) && (
        <div class="group">
          {p.output === 'video' && p.background.length > 0 && (
            <Segmented
              label="Clip sound"
              value={p.mix.mode}
              options={[
                ['mix', 'Mix with clip sound'],
                ['replace', 'Replace clip sound'],
              ]}
              onChange={(mode) => setMix({ mode })}
            />
          )}
          {p.background.length > 0 && p.mix.mode === 'mix' && (
            <Toggle label="Duck music under speech" hint="Lowers the music while the clips have sound of their own." checked={p.mix.duck} onChange={(duck) => setMix({ duck })} />
          )}
          <Toggle label="Even out loudness" hint="Normalises the final mix to streaming loudness (−14 LUFS)." checked={p.mix.normalize} onChange={(normalize) => setMix({ normalize })} />
        </div>
      )}
      {editingTrack && <TrackSheet draft={draft} track={editingTrack} onClose={() => setEditing(null)} />}
    </Section>
  );
}

function TrackSheet({ draft, track, onClose }: { draft: Draft; track: Keyed<BackgroundAudio>; onClose: () => void }) {
  const asset = draft.assets[track.assetId];
  const media = files.get(track.assetId);
  const ref = useRef<HTMLAudioElement>(null);
  const update = (patch: Partial<BackgroundAudio>) =>
    updateDraft((d) => {
      const t = d.project.background.find((x) => x.key === track.key);
      if (!t) return;
      Object.assign(t, patch);
      for (const k of Object.keys(patch) as Array<keyof BackgroundAudio>) if (patch[k] === undefined) delete t[k];
    });
  if (!asset) return null;
  const full = asset.duration ?? 0;
  const start = track.start ?? 0;
  const end = track.end ?? full;

  return (
    <Sheet title={asset.name} onClose={onClose}>
      {media && <audio ref={ref} class="preview-audio" src={media.url} controls preload="metadata" />}
      <div class="group">
        <Slider label="Volume" value={track.volume ?? 1} min={0} max={2} step={0.05} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => update({ volume: v })} />
        <Seconds label="Starts at (on the output)" value={track.offset} onChange={(v) => update({ offset: v ?? 0 })} max={86400} />
        <Toggle label="Loop until the end" checked={!!track.loop} onChange={(loop) => update({ loop })} />
      </div>
      <div class="group">
        <h4>Use part of the file</h4>
        {full > 0 ? (
          <>
            <Slider label="From" value={start} min={0} max={full} step={0.05} format={fmtPrecise} onChange={(v) => update({ start: Math.min(v, end - 0.1) || undefined })} />
            <Slider label="To" value={end} min={0} max={full} step={0.05} format={fmtPrecise} onChange={(v) => update({ end: v >= full - 0.01 ? undefined : Math.max(v, start + 0.1) })} />
          </>
        ) : (
          <div class="row">
            <Seconds label="From" value={track.start} onChange={(v) => update({ start: v })} max={86400} />
            <Seconds label="To" value={track.end} onChange={(v) => update({ end: v })} max={86400} placeholder="end" />
          </div>
        )}
      </div>
      <div class="group">
        <h4>Fades</h4>
        <div class="row">
          <Seconds label="Fade in" value={track.fadeIn} onChange={(v) => update({ fadeIn: v ?? 0 })} max={30} />
          <Seconds label="Fade out" value={track.fadeOut} onChange={(v) => update({ fadeOut: v ?? 0 })} max={30} />
        </div>
      </div>
      <div class="row sheet-actions">
        <button
          class="btn danger"
          onClick={() => {
            updateDraft((d) => {
              d.project.background = d.project.background.filter((x) => x.key !== track.key);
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
