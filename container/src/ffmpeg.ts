import { spawn, type ChildProcess } from 'node:child_process';

export class FfmpegError extends Error {
  log: string;
  constructor(message: string, log: string) {
    super(message);
    this.log = log;
  }
}

const running = new Set<ChildProcess>();

export function killAll() {
  for (const p of running) p.kill('SIGKILL');
}

/**
 * Runs ffmpeg with machine-readable progress on stdout. `onTime` receives the output
 * timestamp in seconds as encoding advances.
 */
export function runFfmpeg(args: string[], onTime?: (seconds: number) => void, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const full = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats', ...args];
    const child = spawn('ffmpeg', full, { stdio: ['ignore', 'pipe', 'pipe'] });
    running.add(child);
    const errLines: string[] = [];
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.startsWith('out_time_us=') || line.startsWith('out_time_ms=')) {
          const us = Number(line.slice(line.indexOf('=') + 1));
          if (Number.isFinite(us) && us >= 0) onTime?.(us / 1e6);
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (line.trim()) errLines.push(line);
      }
      if (errLines.length > 200) errLines.splice(0, errLines.length - 200);
    });
    const abort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', (e) => {
      running.delete(child);
      reject(e);
    });
    child.on('close', (code, sig) => {
      running.delete(child);
      signal?.removeEventListener('abort', abort);
      if (code === 0) return resolve();
      const log = errLines.join('\n');
      const last = errLines.filter((l) => !/^\s*(Last message repeated|frame=)/.test(l)).slice(-3).join(' | ');
      reject(new FfmpegError(sig ? `ffmpeg was stopped (${sig})` : `ffmpeg failed: ${last || `exit code ${code}`}`, log));
    });
  });
}
