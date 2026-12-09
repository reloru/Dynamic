import { render } from 'preact';
import { registerSW } from 'virtual:pwa-register';
import { App } from './app.tsx';
import { boot, setUpdateReady } from './state.ts';
import './styles.css';

const updateSW = registerSW({
  immediate: true,
  onNeedRefresh: () => setUpdateReady(() => void updateSW(true)),
  onRegisteredSW: (_url, registration) => {
    if (!registration) return;
    // A home-screen app resumed from the background doesn't reload, so look for updates on return.
    const check = () => void registration.update().catch(() => {});
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && check());
    setInterval(check, 30 * 60 * 1000);
  },
});
render(<App />, document.getElementById('app')!);
void boot();
