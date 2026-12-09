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

const CHUNK = 2 * 1024 * 1024;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Downloads the result into memory so the share sheet can be opened from a later tap.
 * Fetched in 2 MB ranges, three at a time, each retried on its own: on a weak mobile
 * connection one long download tends to stall or get dropped, small ranges keep going.
 */
async function fetchForShare(status: JobStatus, onProgress: (bytes: number) => void): Promise<File> {
  const r = status.result!;
  const url = fileUrl(status.id, r.filename);
  const count = Math.max(1, Math.ceil(r.size / CHUNK));
  const parts: ArrayBuffer[] = new Array(count);
  const progress = new Array<number>(count).fill(0);
  const report = () => onProgress(progress.reduce((a, b) => a + b, 0));
  let next = 0;
  const worker = async () => {
    while (next < count) {
      const i = next++;
      const start = i * CHUNK;
      const end = Math.min(r.size, start + CHUNK) - 1;
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await fetch(url, { headers: { range: `bytes=${start}-${end}` }, cache: 'no-store', credentials: 'same-origin' });
          if (res.status !== 206 && !(res.status === 200 && start === 0 && end === r.size - 1)) throw new Error(`HTTP ${res.status}`);
          const reader = res.body!.getReader();
          const pieces: Uint8Array[] = [];
          let got = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            pieces.push(value);
            got += value.length;
            progress[i] = got;
            report();
          }
          if (got !== end - start + 1) throw new Error('incomplete');
          const buf = new Uint8Array(got);
          let o = 0;
          for (const p of pieces) {
            buf.set(p, o);
            o += p.length;
          }
          parts[i] = buf.buffer;
          break;
        } catch (e) {
          progress[i] = 0;
          report();
          if (attempt >= 5) throw new Error(`The download kept failing (${e instanceof Error ? e.message : String(e)}). Check your connection and try again.`);
          await sleep(Math.min(8000, 800 * 2 ** attempt));
        }
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const file = new File(parts, r.filename, { type: r.mime });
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
            preparing !== null && r.poster ? (
              // While saving, the player is unloaded so it doesn't compete for a slow connection.
              <img class="preview" src={fileUrl(id, 'poster.jpg')} alt="" />
            ) : (
              <video
                class="preview"
                src={fileUrl(id, r.filename)}
                poster={r.poster ? fileUrl(id, 'poster.jpg') : undefined}
                controls
                playsInline
                preload={r.poster ? 'none' : 'metadata'}
              />
            )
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
                    setShareable(await fetchForShare(status, (bytes) => setPreparing(bytes)));
                  } catch (e) {
                    toast(e instanceof Error ? e.message : String(e));
                  } finally {
                    setPreparing(null);
                  }
                }}
              >
                <Icon name={inIosApp ? 'download' : 'share'} />{' '}
                {preparing !== null ? `Loading ${fmtSize(preparing)} of ${fmtSize(r.size)}` : inIosApp ? 'Save' : 'Prepare to share'}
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
