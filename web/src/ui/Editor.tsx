import { useEffect, useState } from 'preact/hooks';
import { fmtDuration } from '../lib/format.ts';
import { navigate, startRender, timeline, toast, updateDraft, uploadSummary, useApp } from '../state.ts';
import { ClipsSection } from './Clips.tsx';
import { Segmented } from './controls.tsx';
import { Icon } from './icons.tsx';
import { OutputSection } from './Output.tsx';
import { OverlaysSection } from './Overlays.tsx';
import { PreviewSheet } from './Preview.tsx';
import { SoundSection } from './Sound.tsx';

/** Keeps the screen awake while files upload (best effort; not every browser supports it). */
function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let cancelled = false;
    const acquire = async () => {
      try {
        lock = await navigator.wakeLock.request('screen');
        if (cancelled) void lock.release();
      } catch {
        // not allowed right now
      }
    };
    void acquire();
    const onVisible = () => document.visibilityState === 'visible' && void acquire();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      void lock?.release().catch(() => {});
    };
  }, [active]);
}

export function Editor() {
  const { draft } = useApp();
  const p = draft.project;
  const up = uploadSummary(draft);
  const { total, unknown } = timeline(draft);
  const [waiting, setWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  useWakeLock(up.pending > 0);

  const blocked = p.clips.length === 0 || up.failed > 0 || up.missing > 0;

  const go = async () => {
    setBusy(true);
    try {
      await startRender();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setWaiting(false);
    }
  };

  useEffect(() => {
    if (waiting && up.pending === 0 && !blocked && !busy) void go();
    if (waiting && blocked) setWaiting(false);
  }, [waiting, up.pending, blocked]);

  const recipe = draft.recipe;
  let label = 'Render';
  if (busy) label = 'Starting…';
  else if (waiting) label = `Renders after upload · ${Math.round(up.progress * 100)}%`;
  else if (up.pending) label = `Render (uploading ${Math.round(up.progress * 100)}%)`;

  let status = '';
  if (up.missing) status = `${up.missing} ${up.missing === 1 ? 'file needs' : 'files need'} re-adding`;
  else if (up.failed) status = `${up.failed} upload${up.failed === 1 ? '' : 's'} failed`;
  else if (p.clips.length === 0) status = 'Add a clip to start';
  else if (up.pending) status = `Uploading ${Math.round(up.progress * 100)}%`;
  else status = 'Ready';

  return (
    <main class="page editor">
      <header class="topbar">
        <button class="icon-btn" aria-label="Back" onClick={() => navigate({ name: 'home' })}>
          <Icon name="back" />
        </button>
        <input
          class="title-input"
          aria-label="File name"
          placeholder="Untitled"
          value={p.name}
          onInput={(e) => updateDraft((d) => (d.project.name = (e.target as HTMLInputElement).value))}
        />
      </header>

      <Segmented
        label="Output"
        value={p.output}
        options={[
          ['video', 'Video'],
          ['audio', 'Audio only'],
        ]}
        onChange={(output) =>
          updateDraft((d) => {
            d.project.output = output;
          })
        }
      />
      {p.output === 'audio' && p.clips.some((c) => draft.assets[c.assetId]?.kind === 'image') && (
        <p class="warn-box">
          <Icon name="alert" size={16} /> Pictures can’t be part of an audio file. Remove them or switch back to video.
        </p>
      )}

      <ClipsSection draft={draft} />
      <SoundSection draft={draft} highlight={recipe === 'picture-audio' || recipe === 'music-video'} />
      {p.output === 'video' && <OverlaysSection draft={draft} highlight={recipe === 'overlay-video'} />}
      <OutputSection draft={draft} />

      <footer class="action-bar">
        <div class="grow">
          <strong>{p.clips.length ? `${unknown ? '≈ ' : ''}${fmtDuration(total)}` : '—'}</strong>
          <span class={`small ${up.failed || up.missing ? 'bad-text' : 'muted'}`}>{status}</span>
        </div>
        <button class="btn" disabled={p.clips.length === 0} onClick={() => setPreviewing(true)}>
          <Icon name="play" /> Preview
        </button>
        <button
          class="btn primary"
          disabled={blocked || busy || (p.output === 'audio' && p.clips.some((c) => draft.assets[c.assetId]?.kind === 'image'))}
          onClick={() => (up.pending ? setWaiting(!waiting) : void go())}
        >
          <Icon name="sparkle" /> {label}
        </button>
      </footer>
      {previewing && <PreviewSheet draft={draft} onClose={() => setPreviewing(false)} />}
    </main>
  );
}
