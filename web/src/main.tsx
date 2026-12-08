import { render } from 'preact';
import { registerSW } from 'virtual:pwa-register';
import { App } from './app.tsx';
import { boot } from './state.ts';
import './styles.css';

registerSW({ immediate: true });
render(<App />, document.getElementById('app')!);
void boot();
