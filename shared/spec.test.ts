import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyProject, sanitizeName, SpecError, validateProject } from './spec.ts';

const id = (n: number) => `asset${String(n).padStart(17, '0')}`;

function base() {
  const p = emptyProject('video');
  p.assets = [
    { id: id(1), name: 'a.mov', kind: 'video', size: 100 },
    { id: id(2), name: 'b.jpg', kind: 'image', size: 50 },
    { id: id(3), name: 'song.mp3', kind: 'audio', size: 10 },
    { id: id(4), name: 'unused.mov', kind: 'video', size: 10 },
  ];
  p.clips = [{ assetId: id(1), start: 1, end: 4 }, { assetId: id(2), duration: 3 }];
  return p;
}

test('a valid project is normalised and unused assets are dropped', () => {
  const p = validateProject({ ...base(), name: '  My Trip / 2026 ' });
  assert.equal(p.assets.length, 2);
  assert.equal(p.name, 'My Trip 2026');
  assert.deepEqual(p.clips[0], { assetId: id(1), start: 1, end: 4 });
  assert.deepEqual(p.clips[1], { assetId: id(2), duration: 3 });
  assert.equal(p.video.codec, 'auto');
});

test('missing name falls back to a default', () => {
  assert.equal(validateProject(base()).name, 'dynamic');
  assert.equal(sanitizeName('...'), 'dynamic');
});

test('bad input is rejected with a readable message', () => {
  const cases: Array<[unknown, RegExp]> = [
    [null, /project must be an object/],
    [{ ...base(), clips: [] }, /at least one clip/],
    [{ ...base(), clips: [{ assetId: id(9) }] }, /not found/],
    [{ ...base(), clips: [{ assetId: id(1), start: 5, end: 2 }] }, /end must be after start/],
    [{ ...base(), clips: [{ assetId: id(1), volume: 3 }] }, /volume must be between/],
    [{ ...base(), clips: [{ assetId: id(1), rotate: 45 }] }, /rotate/],
    [{ ...base(), output: 'audio' }, /pictures can't go in an audio-only output/],
    [{ ...base(), overlays: [{ assetId: id(1), position: 'top' }] }, /must be a picture/],
    [{ ...base(), background: [{ assetId: id(2) }] }, /audio or video file/],
    [{ ...base(), video: { codec: 'vp8' } }, /codec must be one of/],
    [{ ...base(), assets: [{ ...base().assets[0], id: '../etc' }] }, /id is invalid/],
  ];
  for (const [input, re] of cases) {
    assert.throws(() => validateProject(input), (e: unknown) => e instanceof SpecError && re.test(e.message), String(re));
  }
});

test('total input size is capped', () => {
  const p = base();
  p.assets[0].size = 8 * 1024 ** 3;
  assert.throws(() => validateProject(p), /more than 7 GB/);
});

test('trim fields are dropped for pictures', () => {
  const p = base();
  p.clips = [{ assetId: id(2), start: 2, end: 5, duration: 4 }];
  assert.deepEqual(validateProject(p).clips[0], { assetId: id(2), duration: 4 });
});
