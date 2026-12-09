import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { fmtPrecise } from '../lib/format.ts';
import { buildTimeline, itemEnvelope, masterFade, overlayBox, trackGain, trackPosition, type Timeline } from '../lib/timeline.ts';
import { assetUrl, toast, updateDraft, type Draft } from '../state.ts';
import { Sheet } from './controls.tsx';
import { Icon } from './icons.tsx';

// Plays the timeline on the device so timing can be judged without rendering. A small pool
// of media elements is reused: two for video clips (current + next, so cuts don't wait for
// loading), two for audio clips and one per background track. All sound goes through Web
// Audio so volumes above 100% and fades work (iOS ignores the volume property).

const VIDEO_SLOTS = 2;
const AUDIO_SLOTS = 2;
const TRACK_SLOTS = 4;
const PRELOAD = 1.5;

interface Slot {
  el: HTMLMediaElement;
  gain: GainNode | null;
  item: number | null;
  src?: string;
}

class Engine {
  ctx: AudioContext | null = null;
  video: Slot[] = [];
  audio: Slot[] = [];
  tracks: Slot[] = [];
  playing = false;
  base = 0;
  t0 = 0;
  private unlocked = false;

  attach(video: HTMLMediaElement[], audio: HTMLMediaElement[], tracks: HTMLMediaElement[]) {
    const mk = (el: HTMLMediaElement): Slot => ({ el, gain: null, item: null });
    this.video = video.map(mk);
    this.audio = audio.map(mk);
    this.tracks = tracks.map(mk);
  }

  private all(): Slot[] {
    return [...this.video, ...this.audio, ...this.tracks];
  }

  private ensureAudio() {
    if (this.ctx) return;
    try {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AC();
      for (const s of this.all()) {
        const g = ctx.createGain();
        ctx.createMediaElementSource(s.el).connect(g).connect(ctx.destination);
        s.gain = g;
      }
      this.ctx = ctx;
    } catch {
      this.ctx = null;
    }
  }

  time(): number {
    return this.playing ? this.base + (performance.now() - this.t0) / 1000 : this.base;
  }

  /** Must run inside the tap handler: iOS only lets media start from a user gesture. */
  play(t: number) {
    this.ensureAudio();
    void this.ctx?.resume();
    if (!this.unlocked) {
      for (const s of this.all()) {
        s.el.play().catch(() => {});
        s.el.pause();
      }
      this.unlocked = true;
    }
    this.base = t;
    this.t0 = performance.now();
    this.playing = true;
  }

  pause() {
    this.base = this.time();
    this.playing = false;
    for (const s of this.all()) s.el.pause();
  }

  seek(t: number) {
    this.base = t;
    this.t0 = performance.now();
  }

  dispose() {
    for (const s of this.all()) {
      s.el.pause();
      s.el.removeAttribute('src');
      s.el.load();
    }
    void this.ctx?.close().catch(() => {});
  }

  private setSrc(s: Slot, src: string | undefined) {
    if (s.src === src) return;
    s.src = src;
    if (src) s.el.src = src;
    else {
      s.el.removeAttribute('src');
      s.el.load();
    }
  }

  private setGain(s: Slot, g: number) {
    if (s.gain) s.gain.gain.value = g;
    else s.el.volume = Math.max(0, Math.min(1, g));
  }

  /** Puts element `s` at source time `at`, playing or paused to match the clock. */
  private place(s: Slot, at: number, active: boolean, rest: number) {
    if (!s.src) return;
    const el = s.el;
    const ready = el.readyState >= 1;
    if (active) {
      if (ready && Math.abs(el.currentTime - at) > (this.playing ? 0.35 : 0.04)) el.currentTime = at;
      if (this.playing && el.paused) el.play().catch(() => {});
      if (!this.playing && !el.paused) el.pause();
    } else {
      if (!el.paused) el.pause();
      if (ready && Math.abs(el.currentTime - rest) > 0.05) el.currentTime = rest;
    }
  }

  private assign(pool: Slot[], wanted: number[], srcOf: (i: number) => string | undefined) {
    for (const s of pool) {
      if (s.item !== null && !wanted.includes(s.item)) {
        s.item = null;
        s.el.pause();
        this.setGain(s, 0);
      }
    }
    for (const i of wanted) {
      if (pool.some((s) => s.item === i)) continue;
      const free = pool.find((s) => s.item === null);
      if (!free) continue;
      free.item = i;
      this.setSrc(free, srcOf(i));
    }
  }

  sync(tl: Timeline, t: number, srcFor: (assetId: string) => string | undefined) {
    const fade = masterFade(tl, t);
    for (const [kind, pool] of [['video', this.video], ['audio', this.audio]] as const) {
      const wanted: number[] = [];
      tl.items.forEach((it, i) => {
        if (it.kind === kind && t >= it.start - PRELOAD && t < it.start + it.duration) wanted.push(i);
      });
      this.assign(pool, wanted.slice(0, pool.length), (i) => srcFor(tl.items[i].assetId));
      for (const s of pool) {
        if (s.item === null) continue;
        const it = tl.items[s.item];
        if (!it) continue;
        const active = t >= it.start && t < it.start + it.duration;
        this.place(s, it.srcStart + Math.max(0, t - it.start), active, it.srcStart);
        this.setGain(s, active ? it.volume * itemEnvelope(tl, s.item, t) * fade : 0);
      }
    }
    this.tracks.forEach((s, j) => {
      const tr = tl.tracks[j];
      if (!tr) {
        s.el.pause();
        this.setGain(s, 0);
        return;
      }
      this.setSrc(s, srcFor(tr.assetId));
      const pos = trackPosition(tr, t);
      this.place(s, pos ?? tr.start, pos !== null, tr.start);
      this.setGain(s, pos === null ? 0 : trackGain(tr, t) * fade);
    });
  }
}

const DIPS = new Set(['fadeblack', 'fadewhite']);

/** How visible item i is at time t, plus any dip-to-colour overlay from its transition. */
function visual(tl: Timeline, i: number, t: number): { opacity: number; dip: number } {
  const it = tl.items[i];
  const local = t - it.start;
  if (local < 0 || local >= it.duration) return { opacity: 0, dip: 0 };
  const o = tl.overlap;
  if (o <= 0) return { opacity: 1, dip: 0 };
  if (DIPS.has(tl.transition)) {
    if (i > 0 && local < o) {
      const p = local / o;
      return p < 0.5 ? { opacity: 0, dip: 0 } : { opacity: 1, dip: (1 - p) * 2 };
    }
    if (i < tl.items.length - 1 && local > it.duration - o) {
      const p = (local - (it.duration - o)) / o;
      return p < 0.5 ? { opacity: 1, dip: p * 2 } : { opacity: 0, dip: 0 };
    }
    return { opacity: 1, dip: 0 };
  }
  return { opacity: i > 0 && local < o ? local / o : 1, dip: 0 };
}

function rotateStyle(rotate: number, aspect: number): Record<string, string> {
  if (!rotate) return {};
  const sideways = rotate === 90 || rotate === 270;
  return {
    position: 'absolute',
    left: '50%',
    top: '50%',
    width: sideways ? `${100 / aspect}%` : '100%',
    height: sideways ? `${aspect * 100}%` : '100%',
    transform: `translate(-50%, -50%) rotate(${rotate}deg)`,
  };
}

export function PreviewSheet({ draft, onClose }: { draft: Draft; onClose: () => void }) {
  const tl = useMemo(() => buildTimeline(draft), [draft]);
  const tlRef = useRef(tl);
  tlRef.current = tl;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const engine = useRef(new Engine());
  const videoRefs = useRef<Array<HTMLVideoElement | null>>([]);
  const audioRefs = useRef<Array<HTMLAudioElement | null>>([]);
  const trackRefs = useRef<Array<HTMLAudioElement | null>>([]);
  const barRef = useRef<HTMLDivElement>(null);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [, rerender] = useState(0);
  const srcFor = (id: string) => assetUrl(draftRef.current, id);

  useEffect(() => {
    const e = engine.current;
    e.attach(videoRefs.current as HTMLVideoElement[], audioRefs.current as HTMLAudioElement[], trackRefs.current as HTMLAudioElement[]);
    let raf = 0;
    let lastSlots = '';
    const tick = () => {
      const timeline = tlRef.current;
      let now = e.time();
      if (e.playing && now >= timeline.total) {
        e.pause();
        e.seek(timeline.total);
        now = timeline.total;
        setPlaying(false);
        setT(now);
      }
      e.sync(timeline, Math.min(now, timeline.total), srcFor);
      if (e.playing) setT(now);
      const slots = e.video.map((s) => s.item).join(',');
      if (slots !== lastSlots) {
        lastSlots = slots;
        rerender((n) => n + 1);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      e.dispose();
    };
  }, []);

  const seek = (to: number) => {
    const clamped = Math.max(0, Math.min(tl.total, to));
    engine.current.seek(clamped);
    setT(clamped);
  };

  const toggle = () => {
    const e = engine.current;
    if (e.playing) {
      e.pause();
      setPlaying(false);
    } else {
      const from = t >= tl.total - 0.05 ? 0 : t;
      e.play(from);
      e.sync(tl, from, srcFor);
      setT(from);
      setPlaying(true);
    }
  };

  const scrub = (ev: PointerEvent) => {
    const bar = barRef.current;
    if (!bar || !tl.total) return;
    const at = (x: number) => {
      const r = bar.getBoundingClientRect();
      seek(((x - r.left) / r.width) * tl.total);
    };
    bar.setPointerCapture(ev.pointerId);
    at(ev.clientX);
    const move = (m: PointerEvent) => at(m.clientX);
    const up = () => {
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
      bar.removeEventListener('pointercancel', up);
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
    bar.addEventListener('pointercancel', up);
  };

  const pct = (x: number) => `${tl.total ? Math.max(0, Math.min(100, (x / tl.total) * 100)) : 0}%`;

  // What is on screen / playing now.
  const visible = tl.items.map((_, i) => visual(tl, i, t));
  const currentIndex = (() => {
    let best = -1;
    tl.items.forEach((it, i) => {
      if (t >= it.start && t < it.start + it.duration) best = i;
    });
    if (best === -1 && tl.items.length && t >= tl.total - 0.001) best = tl.items.length - 1;
    return best;
  })();
  const current = currentIndex >= 0 ? tl.items[currentIndex] : null;
  const inFile = current ? current.srcStart + Math.max(0, Math.min(current.duration, t - current.start)) : 0;
  const dip = Math.max(0, ...visible.map((v) => v.dip));
  const black = 1 - masterFade(tl, t);
  const fit = tl.fit === 'cover' ? 'cover' : 'contain';
  const topVisual = [...tl.items.keys()].reverse().find((i) => tl.items[i].kind !== 'audio' && visible[i].opacity > 0);
  const blurSrc = tl.fit === 'blur' && topVisual !== undefined ? draft.assets[tl.items[topVisual].assetId]?.thumb : undefined;

  // Timing shortcuts at the playhead.
  const clipByKey = (key: string) => draft.project.clips.find((c) => c.key === key);
  const act = (msg: string, fn: (d: Draft) => void, moveTo?: number) => {
    updateDraft(fn);
    if (moveTo !== undefined) seek(moveTo);
    toast(msg);
  };
  const time = fmtPrecise(t);

  return (
    <Sheet title="Preview" onClose={onClose}>
      {tl.output === 'video' ? (
        <div class="pv-stage" style={{ aspectRatio: String(tl.aspect), width: `min(100%, ${(46 * tl.aspect).toFixed(2)}vh)` }}>
          {blurSrc && <img class="pv-blur" src={blurSrc} alt="" />}
          {Array.from({ length: VIDEO_SLOTS }, (_, k) => {
            const s = engine.current.video[k];
            const i = s?.item ?? null;
            const it = i !== null ? tl.items[i] : null;
            const op = i !== null ? visible[i].opacity : 0;
            return (
              <video
                key={`v${k}`}
                ref={(el) => { videoRefs.current[k] = el; }}
                class="pv-media"
                playsInline
                preload="auto"
                style={{ opacity: op, zIndex: (i ?? 0) + 1, objectFit: fit, ...(it ? rotateStyle(it.rotate, tl.aspect) : {}) }}
              />
            );
          })}
          {tl.items.map((it, i) =>
            it.kind === 'image' && visible[i].opacity > 0 ? (
              <img
                key={it.key}
                class="pv-media"
                src={srcFor(it.assetId) ?? draft.assets[it.assetId]?.thumb}
                alt=""
                style={{ opacity: visible[i].opacity, zIndex: i + 1, objectFit: fit, ...rotateStyle(it.rotate, tl.aspect) }}
              />
            ) : null,
          )}
          {tl.overlays.map((o) => {
            if (t < o.from || t >= o.to) return null;
            const a = draft.assets[o.assetId];
            const box = overlayBox(o, tl.aspect, a?.width && a.height ? a.width / a.height : 2);
            const src = srcFor(o.assetId) ?? a?.thumb;
            return src ? <img key={o.key} class="pv-overlay" src={src} alt="" style={{ left: `${box.left}%`, top: `${box.top}%`, width: `${box.width}%`, opacity: o.opacity }} /> : null;
          })}
          <div class="pv-fade" style={{ opacity: Math.max(black, dip), background: dip > black && tl.transition === 'fadewhite' ? '#fff' : '#000' }} />
          {current && (
            <span class="pv-label">
              {current.index + 1}. {current.name}
              {current.kind !== 'image' ? ` · ${fmtPrecise(inFile)} in file` : ''}
            </span>
          )}
          {current && current.kind !== 'image' && !srcFor(current.assetId) && <span class="pv-missing">This file isn’t loaded on this device</span>}
        </div>
      ) : (
        <div class="pv-audio">
          <Icon name="wave" size={36} />
          <strong class="ellipsis">{current ? `${current.index + 1}. ${current.name}` : 'Nothing to play'}</strong>
          {current && <span class="muted small">{fmtPrecise(inFile)} into the file</span>}
        </div>
      )}
      {Array.from({ length: AUDIO_SLOTS }, (_, k) => (
        <audio key={`a${k}`} ref={(el) => { audioRefs.current[k] = el; }} preload="auto" />
      ))}
      {Array.from({ length: TRACK_SLOTS }, (_, k) => (
        <audio key={`b${k}`} ref={(el) => { trackRefs.current[k] = el; }} preload="auto" />
      ))}

      <div class="pv-controls">
        <button class="icon-btn" aria-label="Back to start" onClick={() => seek(0)}>
          <Icon name="skipback" />
        </button>
        <button class="btn small ghost" onClick={() => seek(t - 1)}>−1s</button>
        <button class="btn small ghost" onClick={() => seek(t - 0.1)}>−0.1</button>
        <button class="pv-play" aria-label={playing ? 'Pause' : 'Play'} onClick={toggle}>
          <Icon name={playing ? 'pause' : 'play'} size={26} />
        </button>
        <button class="btn small ghost" onClick={() => seek(t + 0.1)}>+0.1</button>
        <button class="btn small ghost" onClick={() => seek(t + 1)}>+1s</button>
      </div>
      <div class="pv-time">
        <strong>{time}</strong> <span class="muted">/ {fmtPrecise(tl.total)}</span>
        {tl.estimated && <span class="muted small"> · some lengths are estimates</span>}
      </div>

      <div class="pv-bar" ref={barRef} onPointerDown={(e) => scrub(e as PointerEvent)} role="slider" aria-label="Timeline" aria-valuemin={0} aria-valuemax={tl.total} aria-valuenow={t}>
        <div class="pv-row">
          {tl.items.map((it, i) => (
            <span key={it.key} class={`pv-seg ${it.kind} ${i === currentIndex ? 'on' : ''}`} style={{ left: pct(it.start), width: pct(it.duration) }}>
              {it.index + 1}
            </span>
          ))}
        </div>
        {tl.tracks.map((tr) => (
          <div class="pv-row thin" key={tr.key}>
            <span class="pv-seg track" style={{ left: pct(tr.offset), width: pct(tr.playLen) }}>
              ♪ {tr.name}
            </span>
          </div>
        ))}
        {tl.overlays.map((o) => (
          <div class="pv-row thin" key={o.key}>
            <span class="pv-seg overlay" style={{ left: pct(o.from), width: pct(o.to - o.from) }}>
              ▣ {draft.assets[o.assetId]?.name ?? 'picture'}
            </span>
          </div>
        ))}
        <span class="pv-head" style={{ left: pct(t) }} />
      </div>

      <div class="group">
        <h4>Set timing at {time}</h4>
        <div class="pv-actions">
          {current && current.kind !== 'image' && (
            <>
              <button
                class="btn small"
                onClick={() => {
                  const c = clipByKey(current.key);
                  const end = c?.end ?? draft.assets[current.assetId]?.duration ?? Infinity;
                  if (inFile >= end - 0.1) return toast('That is at the very end of the clip.');
                  act(`Clip ${current.index + 1} now starts at ${fmtPrecise(inFile)} of its file.`, (d) => {
                    const x = d.project.clips.find((k) => k.key === current.key);
                    if (x) x.start = inFile > 0.01 ? inFile : undefined;
                  }, current.start);
                }}
              >
                Clip {current.index + 1}: start here
              </button>
              <button
                class="btn small"
                onClick={() => {
                  if (inFile <= current.srcStart + 0.1) return toast('That is at the very start of the clip.');
                  act(`Clip ${current.index + 1} now ends at ${fmtPrecise(inFile)} of its file.`, (d) => {
                    const x = d.project.clips.find((k) => k.key === current.key);
                    if (x) x.end = inFile;
                  });
                }}
              >
                Clip {current.index + 1}: end here
              </button>
            </>
          )}
          {current && current.kind === 'image' && (
            <button
              class="btn small"
              onClick={() => {
                const dur = Math.max(0.5, Math.round((t - current.start) * 10) / 10);
                act(`Picture ${current.index + 1} now stays on screen for ${dur} s.`, (d) => {
                  const x = d.project.clips.find((k) => k.key === current.key);
                  if (x) x.duration = dur;
                });
              }}
            >
              Picture {current.index + 1}: end here
            </button>
          )}
          {tl.tracks.map((tr, j) => (
            <span key={tr.key} class="pv-actions">
              <button
                class="btn small"
                onClick={() =>
                  act(`“${tr.name}” now begins at ${time}.`, (d) => {
                    const x = d.project.background.find((k) => k.key === tr.key);
                    if (x) x.offset = Math.round(t * 100) / 100;
                  })
                }
              >
                ♪ {tl.tracks.length > 1 ? `Track ${j + 1}` : 'Music'}: begin here
              </button>
              {!tr.loop && t > tr.offset + 0.1 && t < tr.offset + tr.playLen && (
                <button
                  class="btn small"
                  onClick={() =>
                    act(`“${tr.name}” now stops at ${time}.`, (d) => {
                      const x = d.project.background.find((k) => k.key === tr.key);
                      if (x) x.end = Math.round((tr.start + (t - tr.offset)) * 100) / 100;
                    })
                  }
                >
                  ♪ {tl.tracks.length > 1 ? `Track ${j + 1}` : 'Music'}: stop here
                </button>
              )}
            </span>
          ))}
          {tl.overlays.map((o, j) => (
            <span key={o.key} class="pv-actions">
              <button
                class="btn small"
                onClick={() =>
                  act(`Picture on top now appears at ${time}.`, (d) => {
                    const x = d.project.overlays.find((k) => k.key === o.key);
                    if (x) x.start = t > 0.01 ? Math.round(t * 100) / 100 : undefined;
                  })
                }
              >
                ▣ {tl.overlays.length > 1 ? `Overlay ${j + 1}` : 'Overlay'}: show from here
              </button>
              {t > o.from + 0.1 && (
                <button
                  class="btn small"
                  onClick={() =>
                    act(`Picture on top now disappears at ${time}.`, (d) => {
                      const x = d.project.overlays.find((k) => k.key === o.key);
                      if (x) x.end = Math.round(t * 100) / 100;
                    })
                  }
                >
                  ▣ {tl.overlays.length > 1 ? `Overlay ${j + 1}` : 'Overlay'}: hide from here
                </button>
              )}
            </span>
          ))}
        </div>
        <p class="muted small">
          Play or drag the timeline, pause where you want, then tap a button. This is a quick on-phone preview: transitions, ducking and loudness are
          approximate; the render is exact.
        </p>
      </div>
    </Sheet>
  );
}
