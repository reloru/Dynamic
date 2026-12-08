import { useState } from 'preact/hooks';
import { signIn } from '../state.ts';
import { Icon } from './icons.tsx';

export function Lock({ configured }: { configured: boolean }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: Event) => {
    e.preventDefault();
    if (!code.trim()) return;
    setBusy(true);
    setError('');
    try {
      await signIn(code);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main class="lock">
      <div class="lock-card">
        <img src="/icon.svg" alt="" width={72} height={72} class="lock-logo" />
        <h1>Dynamic</h1>
        <p class="muted">Stitch videos and audio at full quality.</p>
        {configured ? (
          <form onSubmit={submit}>
            <label class="field">
              <span>Access code</span>
              <input
                type="text"
                inputMode="text"
                autoComplete="one-time-code"
                autoCapitalize="characters"
                spellcheck={false}
                placeholder="XXXX-XXXX-XXXX"
                value={code}
                onInput={(e) => setCode((e.target as HTMLInputElement).value)}
              />
            </label>
            {error && <p class="error">{error}</p>}
            <button class="btn primary block" disabled={busy || !code.trim()}>
              <Icon name="lock" /> {busy ? 'Checking…' : 'Unlock'}
            </button>
          </form>
        ) : (
          <p class="error">No access code has been set up on the server yet.</p>
        )}
      </div>
    </main>
  );
}
