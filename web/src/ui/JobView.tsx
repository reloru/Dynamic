import { useEffect, useState } from 'preact/hooks';
import { isTerminal, type JobStage, type JobStatus } from '../../../shared/spec.ts';
import { api, ApiError, fileUrl } from '../lib/api.ts';
import { fmtDuration, fmtSize } from '../lib/format.ts';
import { getState, hasContent, navigate, recordStatus, toast, useApp } from '../state.ts';
import { Icon } from './icons.tsx';

const STEPS: Array<{ stage: JobStage[]; label: string }> = [
  { stage: ['queued', 'starting'], label: 'Starting the renderer' },
  { stage: ['downloading'], label: 'Fetching your files' },
  { stage: ['probing'], label: 'Inspecting' },
  { stage: ['rendering'], label: 'Rendering' },
  { stage: ['uploading'], label: 'Saving' },
];

function stepIndex(stage: JobStage): number {
  if (stage === 'done') return STEPS.length;
  return Math.max(0, STEPS.findIndex((s) => s.stage.includes(stage)));
}

function isIosHomeScreenApp(): boolean {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
  return ios && standalone;
}

/** Downloads the result into memory so the share sheet can be opened from a later tap. */
async function fetchForShare(status: JobStatus, onProgress: (p: number) => void): Promise<File> {
  const r = status.result!;
  const res = await fetch(fileUrl(status.id, r.filename));
  if (!res.ok || !res.body) throw new Error('Could not fetch the file');
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress(got / r.size);
  }
  const file = new File(chunks as BlobPart[], r.filename, { type: r.mime });
  if (navigator.canShare && !navigator.canShare({ files: [file] })) throw new Error('This browser can’t share this file — use Save instead.');
  return file;
}

export function JobView({ id }: { id: string }) {
  const app = useApp();
  const known = app.history.find((h) => h.id === id)?.status;
  const [status, setStatus] = useState<JobStatus | undefined>(known);
  const [error, setError] = useState('');
  // Safari only opens the share sheet straight from a tap, so sharing takes two taps:
  // the first loads the file, the second calls navigator.share() with nothing awaited before it.
  const [preparing, setPreparing] = useState<number | null>(null);
  const [shareable, setShareable] = useState<File | null>(null);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const s = await api.job(id);
        if (stop) return;
        setStatus(s);
        setError('');
        void recordStatus(s);
        if (isTerminal(s.stage)) return;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) {
          setError('This render no longer exists.');
          return;
        }
        setError(e instanceof Error ? e.message : String(e));
      }
      if (!stop) timer = setTimeout(poll, document.visibilityState === 'visible' ? 1500 : 5000);
    };
    void poll();
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        clearTimeout(timer);
        void poll();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stop = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [id]);

  const r = status?.result;
  const running = status && !isTerminal(status.stage);
  const current = status ? stepIndex(status.stage) : 0;
  const canShare = typeof navigator.share === 'function';
  // In an iPhone home-screen app, opening the file directly shows it full screen with no way back,
  // so saving there always goes through the share sheet.
  const inIosApp = isIosHomeScreenApp() && canShare;

  return (
    <main class="page job">
      <header class="topbar">
        <button class="icon-btn" aria-label="Back" onClick={() => navigate({ name: 'home' })}>
          <Icon name="back" />
        </button>
        <h1 class="ellipsis">{r?.filename ?? status?.name ?? 'Render'}</h1>
      </header>

      {error && !status && <p class="error">{error}</p>}

      {running && status && (
        <section class="panel">
          <ol class="steps">
            {STEPS.map((s, i) => (
              <li key={s.label} class={i < current ? 'done' : i === current ? 'now' : ''}>
                <span class="dot">{i < current ? <Icon name="check" size={14} /> : null}</span>
                <span class="grow">
                  <span>{s.label}</span>
                  {i === current && (
                    <>
                      {status.message !== s.label && <span class="muted small block">{status.message}</span>}
                      {(status.stage !== 'queued' && status.stage !== 'starting') && (
                        <span class="bar big">
                          <span style={{ width: `${Math.round(status.progress * 100)}%` }} />
                        </span>
                      )}
                    </>
                  )}
                </span>
              </li>
            ))}
          </ol>
          <p class="muted small">You can leave this screen or close the app — the render keeps going and shows up under Recent renders.</p>
          {error && <p class="error small">{error}</p>}
          <button
            class="btn ghost"
            onClick={async () => {
              if (!confirm('Stop this render?')) return;
              try {
                const s = await api.cancelJob(id);
                setStatus(s);
                void recordStatus(s);
              } catch (e) {
                toast(e instanceof Error ? e.message : String(e));
              }
            }}
          >
            <Icon name="x" /> Cancel
          </button>
        </section>
      )}

      {status?.stage === 'error' && (
        <section class="panel">
          <p class="error">
            <Icon name="alert" /> {status.error ?? 'The render failed.'}
          </p>
          <div class="row">
            {hasContent(getState().draft) && (
              <button class="btn primary" onClick={() => navigate({ name: 'edit' })}>
                <Icon name="edit" /> Back to the editor
              </button>
            )}
          </div>
        </section>
      )}

      {status?.stage === 'cancelled' && (
        <section class="panel">
          <p class="muted">This render was cancelled.</p>
          {hasContent(getState().draft) && (
            <button class="btn primary" onClick={() => navigate({ name: 'edit' })}>
              <Icon name="edit" /> Back to the editor
            </button>
          )}
        </section>
      )}

      {status?.stage === 'done' && r && (
        <section class="panel result">
          {status.output === 'video' ? (
            <video class="preview" src={fileUrl(id, r.filename)} controls playsInline preload="metadata" />
          ) : (
            <div class="audio-result">
              <Icon name="wave" size={40} />
              <audio src={fileUrl(id, r.filename)} controls preload="metadata" />
            </div>
          )}
          <div class="badges">
            {r.lossless && <span class="chip ok">Lossless</span>}
            <span class="chip">{fmtDuration(r.duration)}</span>
            <span class="chip">{fmtSize(r.size)}</span>
            {r.width && r.height && (
              <span class="chip">
                {r.width}×{r.height}
              </span>
            )}
          </div>
          <p class="summary">{r.summary}</p>
          {r.notes.length > 0 && (
            <ul class="notes">
              {r.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
          <div class="row actions">
            {!inIosApp && (
              <a class="btn primary" href={fileUrl(id, r.filename, true)} download={r.filename}>
                <Icon name="download" /> Save
              </a>
            )}
            {canShare && !shareable && (
              <button
                class={`btn ${inIosApp ? 'primary' : ''}`}
                disabled={preparing !== null}
                onClick={async () => {
                  if (r.size > 1.5 * 1024 ** 3 && !confirm('This file is large; saving from the app loads it into memory first. Continue?')) return;
                  setPreparing(0);
                  try {
                    setShareable(await fetchForShare(status, (p) => setPreparing(p)));
                  } catch (e) {
                    toast(e instanceof Error ? e.message : String(e));
                  } finally {
                    setPreparing(null);
                  }
                }}
              >
                <Icon name={inIosApp ? 'download' : 'share'} />{' '}
                {preparing !== null ? `Preparing ${Math.round(preparing * 100)}%` : inIosApp ? 'Save' : 'Prepare to share'}
              </button>
            )}
            {canShare && shareable && (
              <button
                class={`btn ${inIosApp ? 'primary' : ''}`}
                onClick={() => {
                  navigator.share({ files: [shareable], title: shareable.name }).catch((e: unknown) => {
                    if (!(e instanceof DOMException && e.name === 'AbortError')) toast(e instanceof Error ? e.message : String(e));
                  });
                }}
              >
                <Icon name="share" /> {inIosApp ? 'Save to Photos or Files' : 'Share / Save to Photos'}
              </button>
            )}
          </div>
          {inIosApp && (
            <p class="muted small">
              {shareable
                ? 'Tap the button, then choose “Save Video” for Photos or “Save to Files”.'
                : 'Saving loads the file first, then opens the share sheet with “Save Video” and “Save to Files”.'}
            </p>
          )}
          <p class="muted small">Kept on the server for 7 days.</p>
          <div class="row">
            {hasContent(getState().draft) && (
              <button class="btn ghost" onClick={() => navigate({ name: 'edit' })}>
                <Icon name="edit" /> Edit again
              </button>
            )}
            <button class="btn ghost" onClick={() => navigate({ name: 'home' })}>
              <Icon name="plus" /> New project
            </button>
          </div>
        </section>
      )}
    </main>
  );
}
