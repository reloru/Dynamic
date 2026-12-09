import { useEffect } from 'preact/hooks';
import { isTerminal } from '../../../shared/spec.ts';
import { api } from '../lib/api.ts';
import { fmtAgo, fmtDuration, fmtSize } from '../lib/format.ts';
import { ACCEPT, pickFiles } from '../lib/pick.ts';
import {
  activeJobs,
  addFiles,
  forgetJob,
  getState,
  hasContent,
  navigate,
  newDraft,
  recordStatus,
  useApp,
  type AddTarget,
  type HistoryEntry,
  type Recipe,
} from '../state.ts';
import { Icon } from './icons.tsx';

interface RecipeDef {
  id: Recipe;
  title: string;
  desc: string;
  icon: string;
  output: 'video' | 'audio';
  accept: string;
  target: AddTarget;
}

const RECIPES: RecipeDef[] = [
  { id: 'stitch-video', title: 'Stitch videos', desc: 'Join clips and photos into one video', icon: 'film', output: 'video', accept: ACCEPT.visual, target: 'clips' },
  { id: 'stitch-audio', title: 'Stitch audio', desc: 'Join songs, recordings or voice notes', icon: 'music', output: 'audio', accept: ACCEPT.audioish, target: 'clips' },
  { id: 'extract-audio', title: 'Video → audio', desc: 'Keep just the sound of a video', icon: 'convert', output: 'audio', accept: ACCEPT.video, target: 'clips' },
  { id: 'picture-audio', title: 'Picture + audio', desc: 'Turn a photo and a song into a video', icon: 'image', output: 'video', accept: ACCEPT.image, target: 'clips' },
  { id: 'music-video', title: 'Add music to video', desc: 'Lay a song or voice-over on top', icon: 'volume', output: 'video', accept: ACCEPT.video, target: 'clips' },
  { id: 'overlay-video', title: 'Add a picture to video', desc: 'Logo, watermark or sticker on top', icon: 'layers', output: 'video', accept: ACCEPT.video, target: 'clips' },
];

function startRecipe(r: RecipeDef) {
  if (hasContent(getState().draft) && !confirm('Start a new project? Your current draft will be replaced.')) return;
  newDraft(r.output, r.id);
  const picked = pickFiles(r.accept, r.id !== 'extract-audio' && r.id !== 'picture-audio');
  navigate({ name: 'edit' });
  void picked.then((files) => {
    if (files.length) addFiles(files, r.target);
  });
}

function StatusChip({ entry }: { entry: HistoryEntry }) {
  const s = entry.status;
  if (!s) return <span class="chip">Queued</span>;
  if (s.stage === 'done') return <span class="chip ok">Ready</span>;
  if (s.stage === 'error') return <span class="chip bad">Failed</span>;
  if (s.stage === 'cancelled') return <span class="chip">Cancelled</span>;
  return <span class="chip busy">{Math.round(s.progress * 100)}% {s.stage}</span>;
}

export function Home() {
  const app = useApp();
  const draft = app.draft;
  const clips = draft.project.clips.length;

  useEffect(() => {
    let stop = false;
    const poll = async () => {
      for (const h of activeJobs()) {
        try {
          await recordStatus(await api.job(h.id));
        } catch {
          // keep the old status; the job page shows errors
        }
      }
      if (!stop && activeJobs().length) timer = setTimeout(poll, 4000);
    };
    let timer = setTimeout(poll, 300);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [app.history.length]);

  return (
    <main class="page home">
      <header class="topbar">
        <div class="brand">
          <img src="/icon.svg" alt="" width={32} height={32} />
          <span>Dynamic</span>
        </div>
        <button
          class="icon-btn"
          aria-label="Sign out"
          title="Sign out"
          onClick={async () => {
            if (!confirm('Sign out of Dynamic on this device?')) return;
            await api.logout().catch(() => {});
            location.reload();
          }}
        >
          <Icon name="logout" />
        </button>
      </header>

      {hasContent(draft) && (
        <button class="card continue" onClick={() => navigate({ name: 'edit' })}>
          <div class="continue-icon">
            <Icon name="edit" />
          </div>
          <div class="grow">
            <strong>Continue “{draft.project.name || 'Untitled'}”</strong>
            <span class="muted">
              {draft.project.output === 'video' ? 'Video' : 'Audio'} · {clips} {clips === 1 ? 'clip' : 'clips'} · edited {fmtAgo(draft.updatedAt)}
            </span>
          </div>
          <Icon name="chevron" />
        </button>
      )}

      <h2 class="section-title">What do you want to make?</h2>
      <div class="recipes">
        {RECIPES.map((r) => (
          <button class="recipe" key={r.id} onClick={() => startRecipe(r)}>
            <span class={`recipe-icon ${r.output}`}>
              <Icon name={r.icon} size={22} />
            </span>
            <strong>{r.title}</strong>
            <span class="muted small">{r.desc}</span>
          </button>
        ))}
      </div>

      <section class="stack">
        <h2 class="section-title">Recent renders</h2>
        {app.history.length === 0 ? (
          <p class="muted empty">Finished files show up here for 7 days.</p>
        ) : (
          <ul class="history">
            {app.history.map((h) => (
              <li key={h.id}>
                <button class="history-item" onClick={() => navigate({ name: 'job', id: h.id })}>
                  <span class={`hist-icon ${h.output}`}>
                    <Icon name={h.output === 'video' ? 'film' : 'wave'} />
                  </span>
                  <span class="grow">
                    <strong class="ellipsis">{h.status?.result?.filename ?? h.name}</strong>
                    <span class="muted small">
                      {fmtAgo(h.createdAt)}
                      {h.status?.result ? ` · ${fmtDuration(h.status.result.duration)} · ${fmtSize(h.status.result.size)}` : ''}
                    </span>
                  </span>
                  <StatusChip entry={h} />
                </button>
                {h.status && isTerminal(h.status.stage) && (
                  <button class="icon-btn subtle" aria-label="Remove from list" onClick={() => void forgetJob(h.id)}>
                    <Icon name="x" size={16} />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <p class="tip">
        <Icon name="sparkle" size={16} />
        <span>
          On iPhone, pick files from <strong>Files</strong> (“Choose File”) for untouched originals — the Photos picker can hand over a compressed copy.
        </span>
      </p>
      <p class="version">Version {__BUILD__}</p>
    </main>
  );
}
