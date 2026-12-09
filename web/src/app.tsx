import { uploadSummary, useApp } from './state.ts';
import { Editor } from './ui/Editor.tsx';
import { Home } from './ui/Home.tsx';
import { JobView } from './ui/JobView.tsx';
import { Lock } from './ui/Lock.tsx';

export function App() {
  const app = useApp();
  if (app.authed === null) {
    return (
      <main class="splash">
        <img src="/icon.svg" alt="" width={64} height={64} />
      </main>
    );
  }
  if (!app.authed) return <Lock configured={app.configured} />;
  return (
    <>
      {app.route.name === 'home' && <Home />}
      {app.route.name === 'edit' && <Editor />}
      {app.route.name === 'job' && <JobView id={app.route.id} key={app.route.id} />}
      {app.updateReady && (
        <div class="update-banner" role="status">
          <span class="grow">
            A new version of Dynamic is ready.
            {uploadSummary(app.draft).pending > 0 ? ' Reloading pauses uploads; they resume when you re-add the files.' : ''}
          </span>
          <button class="btn small primary" onClick={() => app.updateReady?.()}>
            Reload
          </button>
        </div>
      )}
      {app.toast && (
        <div class="toast" role="status">
          {app.toast}
        </div>
      )}
    </>
  );
}
