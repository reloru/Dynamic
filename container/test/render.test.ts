// End-to-end renderer tests: real ffmpeg on generated fixtures. Run inside the renderer image
// (see package.json "test:container") so the ffmpeg build matches production.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { readMediaMeta } from '../../web/src/lib/mp4.ts';
import { asset, makeFixtures, meanVolume, project, render } from './helpers.ts';

/** The `colr` box Apple players read HDR/SDR from. */
async function colourOf(path: string) {
  const data = readFileSync(path);
  const meta = await readMediaMeta({ size: data.length, slice: (s, e) => ({ arrayBuffer: async () => data.buffer.slice(data.byteOffset + s, data.byteOffset + e) as ArrayBuffer }) });
  return meta?.video?.colour;
}

let fx: Record<string, string>;

before(async () => {
  fx = await makeFixtures();
});

const near = (actual: number | null | undefined, expected: number, tol = 0.15) => {
  assert.ok(actual !== null && actual !== undefined, 'duration missing');
  assert.ok(Math.abs(actual - expected) <= tol, `expected ≈${expected}s, got ${actual}s`);
};

describe('video output', () => {
  test('identical clips are joined losslessly', async () => {
    const a = asset(fx, 'a1080.mp4');
    const b = asset(fx, 'a1080.mp4');
    const { result, info, api } = await render(project('video', { assets: [a, b], clips: [{ assetId: a.id }, { assetId: b.id }] }), [a, b]);
    assert.ok(result, api.error ?? 'no result');
    assert.equal(result.lossless, true);
    assert.equal(info!.video!.codec, 'h264');
    assert.equal(info!.audio!.codec, 'aac');
    near(result.duration, 6, 0.1);
    assert.deepEqual(api.stages, ['downloading', 'probing', 'rendering', 'uploading']);
    assert.equal(result.poster, true);
    assert.ok(api.posterPath);
  });

  test('adding music keeps the original video stream', async () => {
    const a = asset(fx, 'a1080.mp4');
    const m = asset(fx, 'music.mp3');
    const { result, info, api } = await render(
      project('video', { assets: [a, m], clips: [{ assetId: a.id }], background: [{ assetId: m.id, volume: 0.5 }] }),
      [a, m],
    );
    assert.ok(result, api.error ?? '');
    assert.equal(result.lossless, false);
    assert.match(result.summary, /Original video copied/);
    assert.equal(info!.video!.codec, 'h264');
    near(result.duration, 3, 0.1);
  });

  test('mixed sizes, frame rates, silent clips and pictures are re-encoded together', async () => {
    const a = asset(fx, 'a1080.mp4');
    const c = asset(fx, 'c720p60_silent.mp4');
    const v = asset(fx, 'vertical.mp4');
    const p = asset(fx, 'photo.png');
    const { result, info, api } = await render(
      project('video', {
        assets: [a, c, v, p],
        clips: [{ assetId: a.id }, { assetId: c.id }, { assetId: v.id }, { assetId: p.id, duration: 1.5 }],
      }),
      [a, c, v, p],
    );
    assert.ok(result, api.error ?? '');
    assert.equal(result.lossless, false);
    assert.equal(info!.video!.width, 1920);
    assert.equal(info!.video!.height, 1080);
    assert.equal(info!.video!.fps, 60);
    assert.equal(info!.video!.pixFmt, 'yuv420p');
    assert.deepEqual(await colourOf(api.outPath), { primaries: 1, transfer: 1, matrix: 1 });
    assert.equal(info!.audio!.codec, 'aac');
    near(result.duration, 3 + 2 + 2 + 1.5, 0.12);
    assert.ok(result.notes.some((n) => /no sound/.test(n)), result.notes.join('|'));
  });

  test('crossfade transitions shorten the timeline', async () => {
    const a = asset(fx, 'a1080.mp4');
    const b = asset(fx, 'b1080.mp4');
    const c = asset(fx, 'a1080.mp4');
    const p = project('video', { assets: [a, b, c], clips: [{ assetId: a.id }, { assetId: b.id }, { assetId: c.id }] });
    p.video.transition = 'fade';
    p.video.transitionDuration = 0.5;
    const { result, api } = await render(p, [a, b, c]);
    assert.ok(result, api.error ?? '');
    near(result.duration, 3 + 2 + 3 - 2 * 0.5, 0.12);
  });

  test('trimming cuts the clip precisely', async () => {
    const a = asset(fx, 'a1080.mp4');
    const { result, api } = await render(project('video', { assets: [a], clips: [{ assetId: a.id, start: 1, end: 2.5 }] }), [a]);
    assert.ok(result, api.error ?? '');
    assert.equal(result.lossless, false);
    near(result.duration, 1.5, 0.1);
  });

  test('HDR footage stays HDR in HEVC output', async () => {
    const h = asset(fx, 'hlg.mov');
    const a = asset(fx, 'a1080.mp4');
    const { result, info, api } = await render(project('video', { assets: [h, a], clips: [{ assetId: h.id }, { assetId: a.id }] }), [h, a]);
    assert.ok(result, api.error ?? '');
    assert.equal(info!.video!.codec, 'hevc');
    assert.equal(info!.video!.codecTag, 'hvc1');
    assert.equal(info!.video!.colorTransfer, 'arib-std-b67');
    assert.equal(info!.video!.colorPrimaries, 'bt2020');
    assert.equal(info!.video!.bitDepth, 10);
    assert.deepEqual(await colourOf(api.outPath), { primaries: 9, transfer: 18, matrix: 9 });
    near(result.duration, 5, 0.12);
  });

  test('HDR footage is tone-mapped when SDR is requested', async () => {
    const h = asset(fx, 'hlg.mov');
    const p = project('video', { assets: [h], clips: [{ assetId: h.id }] });
    p.video.hdr = 'sdr';
    const { result, info, api } = await render(p, [h]);
    assert.ok(result, api.error ?? '');
    assert.equal(info!.video!.codec, 'h264');
    assert.equal(info!.video!.colorTransfer, 'bt709');
    assert.deepEqual(await colourOf(api.outPath), { primaries: 1, transfer: 1, matrix: 1 });
    assert.ok(result.notes.some((n) => /tone-mapped/.test(n)));
  });

  test('a single HDR clip is copied losslessly by default', async () => {
    const h = asset(fx, 'hlg.mov');
    const { result, info, api } = await render(project('video', { assets: [h], clips: [{ assetId: h.id }] }), [h]);
    assert.ok(result, api.error ?? '');
    assert.equal(result.lossless, true);
    assert.equal(info!.video!.colorTransfer, 'arib-std-b67');
    assert.equal(info!.video!.codecTag, 'hvc1');
  });

  test('picture + audio becomes a video as long as the audio', async () => {
    const p = asset(fx, 'photo.png');
    const m = asset(fx, 'music.mp3');
    const { result, info, api } = await render(
      project('video', { assets: [p, m], clips: [{ assetId: p.id }], background: [{ assetId: m.id }] }),
      [p, m],
    );
    assert.ok(result, api.error ?? '');
    near(result.duration, 8, 0.12);
    assert.equal(info!.video!.height, 1200 >= 1080 ? 1200 : 1080);
    assert.equal(info!.audio!.codec, 'aac');
  });

  test('picture overlay and blurred background fill', async () => {
    const v = asset(fx, 'vertical.mp4');
    const l = asset(fx, 'logo.png');
    const p = project('video', {
      assets: [v, l],
      clips: [{ assetId: v.id }],
      overlays: [{ assetId: l.id, position: 'bottom-right', scale: 0.2, opacity: 0.8, margin: 0.03, start: 0.5 }],
    });
    p.video.aspect = '16:9';
    p.video.resolution = '1080';
    p.video.fit = 'blur';
    const { result, info, api } = await render(p, [v, l]);
    assert.ok(result, api.error ?? '');
    assert.equal(info!.video!.width, 1920);
    assert.equal(info!.video!.height, 1080);
    near(result.duration, 2, 0.1);
  });

  test('portrait phone video keeps its orientation', async () => {
    const r = asset(fx, 'rotated.mp4');
    const p = project('video', { assets: [r], clips: [{ assetId: r.id, start: 0.5 }] });
    const { result, info, api } = await render(p, [r]);
    assert.ok(result, api.error ?? '');
    assert.equal(info!.video!.displayWidth, 1080);
    assert.equal(info!.video!.displayHeight, 1920);
  });

  test('rotated clips are copied with their rotation intact', async () => {
    const r = asset(fx, 'rotated.mp4');
    const { result, info, api } = await render(project('video', { assets: [r], clips: [{ assetId: r.id }] }), [r]);
    assert.ok(result, api.error ?? '');
    assert.equal(result.lossless, true);
    assert.equal(info!.video!.displayWidth, 1080);
    assert.equal(info!.video!.displayHeight, 1920);
  });

  test('replace mode with a looping track and ducking variants', async () => {
    const a = asset(fx, 'a1080.mp4');
    const b = asset(fx, 'b1080.mp4');
    const s = asset(fx, 'short.mp3');
    const p = project('video', {
      assets: [a, b, s],
      clips: [{ assetId: a.id }, { assetId: b.id, volume: 0.5 }],
      background: [{ assetId: s.id, loop: true, fadeOut: 1, offset: 0.5 }],
    });
    p.mix.mode = 'replace';
    const replaced = await render(p, [a, b, s]);
    assert.ok(replaced.result, replaced.api.error ?? '');
    near(replaced.result.duration, 5, 0.1);
    near(replaced.info!.audio!.duration, 5, 0.1);

    p.mix.mode = 'mix';
    p.mix.duck = true;
    p.mix.normalize = true;
    p.video.fadeIn = 0.5;
    p.video.fadeOut = 0.5;
    const ducked = await render(p, [a, b, s]);
    assert.ok(ducked.result, ducked.api.error ?? '');
    near(ducked.result.duration, 5, 0.1);
    assert.ok((await meanVolume(ducked.api.outPath)) > -40);
  });

  test('pictures only, no audio, explicit settings', async () => {
    const p1 = asset(fx, 'photo.png');
    const p2 = asset(fx, 'portrait.jpg');
    const p = project('video', { assets: [p1, p2], clips: [{ assetId: p1.id, duration: 1 }, { assetId: p2.id, duration: 1, rotate: 90 }] });
    p.video.codec = 'hevc';
    p.video.resolution = '720';
    p.video.aspect = '9:16';
    p.video.fit = 'cover';
    p.video.fps = '24';
    p.video.transition = 'slideleft';
    const { result, info, api } = await render(p, [p1, p2]);
    assert.ok(result, api.error ?? '');
    assert.equal(info!.video!.codec, 'hevc');
    assert.equal(info!.video!.width, 720);
    assert.equal(info!.video!.height, 1280);
    assert.equal(info!.audio, null);
  });

  test('an empty trim is reported clearly', async () => {
    const a = asset(fx, 'a1080.mp4');
    const { result, api } = await render(project('video', { assets: [a], clips: [{ assetId: a.id, start: 10 }] }), [a]);
    assert.equal(result, null);
    assert.match(api.error ?? '', /empty after trimming/);
  });
});

describe('audio output', () => {
  test('audio is extracted from a video without re-encoding', async () => {
    const a = asset(fx, 'a1080.mp4');
    const { result, info, api } = await render(project('audio', { assets: [a], clips: [{ assetId: a.id }] }), [a]);
    assert.ok(result, api.error ?? '');
    assert.equal(result.lossless, true);
    assert.equal(result.filename, 'test.m4a');
    assert.equal(info!.video, null);
    assert.equal(info!.audio!.codec, 'aac');
    assert.equal(result.poster, undefined);
  });

  test('matching songs are joined losslessly', async () => {
    const a = asset(fx, 'songA.m4a');
    const b = asset(fx, 'songB.m4a');
    const { result, api } = await render(project('audio', { assets: [a, b], clips: [{ assetId: a.id }, { assetId: b.id }] }), [a, b]);
    assert.ok(result, api.error ?? '');
    assert.equal(result.lossless, true);
    near(result.duration, 5, 0.1);
  });

  test('lossless sources produce 24-bit FLAC by default', async () => {
    const m = asset(fx, 'music.mp3');
    const w = asset(fx, 'voice24.wav');
    const { result, info, api } = await render(project('audio', { assets: [m, w], clips: [{ assetId: m.id }, { assetId: w.id }] }), [m, w]);
    assert.ok(result, api.error ?? '');
    assert.equal(info!.audio!.codec, 'flac');
    assert.equal(info!.audio!.bits, 24);
    near(result.duration, 11, 0.12);
  });

  test('crossfade, fades, normalisation and every format', async () => {
    const a = asset(fx, 'songA.m4a');
    const v = asset(fx, 'vertical.mp4');
    const expected: Record<string, string> = { mp3: 'mp3', wav: 'pcm_s16le', flac: 'flac', alac: 'alac', opus: 'opus', m4a: 'aac' };
    for (const format of Object.keys(expected)) {
      const p = project('audio', { assets: [a, v], clips: [{ assetId: a.id }, { assetId: v.id, start: 0.5 }] });
      p.audio.format = format as never;
      p.audio.crossfade = 0.5;
      p.audio.fadeIn = 0.3;
      p.audio.fadeOut = 0.3;
      p.mix.normalize = true;
      const { result, info, api } = await render(p, [a, v]);
      assert.ok(result, `${format}: ${api.error}`);
      assert.equal(info!.audio!.codec, expected[format], format);
      near(result.duration, 3 + 1.5 - 0.5, 0.15);
    }
  });

  test('pictures are rejected for audio output', async () => {
    const p = asset(fx, 'photo.png');
    const { result, api } = await render(project('audio', { assets: [p], clips: [{ assetId: p.id }] }), [p]);
    assert.equal(result, null);
    assert.match(api.error ?? '', /picture/);
  });
});
