import type { AudioSettings, VideoSettings } from '../../../shared/spec.ts';
import { updateDraft, type Draft } from '../state.ts';
import { Section, Seconds, Select, Slider, Toggle } from './controls.tsx';

export function OutputSection({ draft }: { draft: Draft }) {
  const p = draft.project;
  const v = p.video;
  const a = p.audio;
  const setV = (patch: Partial<VideoSettings>) => updateDraft((d) => Object.assign(d.project.video, patch));
  const setA = (patch: Partial<AudioSettings>) => updateDraft((d) => Object.assign(d.project.audio, patch));

  if (p.output === 'audio') {
    return (
      <Section title="Audio file" icon="wave">
        <Select
          label="Format"
          value={a.format}
          onChange={(format) => setA({ format })}
          options={[
            ['auto', 'Best automatically'],
            ['m4a', 'M4A · AAC 320 kbps (plays everywhere)'],
            ['mp3', 'MP3 · 320 kbps'],
            ['alac', 'ALAC · lossless (Apple)'],
            ['flac', 'FLAC · lossless'],
            ['wav', 'WAV · uncompressed'],
            ['opus', 'Opus · 256 kbps'],
          ]}
          hint="“Best” copies the original audio untouched when it can, otherwise picks lossless FLAC for lossless sources or AAC 320 kbps."
        />
        <div class="row">
          <Seconds label="Crossfade" value={a.crossfade} onChange={(crossfade) => setA({ crossfade: crossfade ?? 0 })} max={5} />
          <Seconds label="Fade in" value={a.fadeIn} onChange={(fadeIn) => setA({ fadeIn: fadeIn ?? 0 })} max={30} />
          <Seconds label="Fade out" value={a.fadeOut} onChange={(fadeOut) => setA({ fadeOut: fadeOut ?? 0 })} max={30} />
        </div>
        <Toggle label="Lossless when possible" hint="Join or extract without re-encoding when nothing needs changing." checked={a.lossless} onChange={(lossless) => setA({ lossless })} />
      </Section>
    );
  }

  return (
    <Section title="Video file" icon="film">
      <div class="grid2">
        <Select
          label="Quality"
          value={v.quality}
          onChange={(quality) => setV({ quality })}
          options={[
            ['max', 'Maximum'],
            ['high', 'High (smaller file)'],
          ]}
        />
        <Select
          label="Codec"
          value={v.codec}
          onChange={(codec) => setV({ codec })}
          options={[
            ['auto', 'Auto'],
            ['h264', 'H.264 (most compatible)'],
            ['hevc', 'HEVC (smaller, keeps HDR)'],
          ]}
        />
        <Select
          label="Resolution"
          value={v.resolution}
          onChange={(resolution) => setV({ resolution })}
          options={[
            ['auto', 'Auto (largest clip)'],
            ['2160', '4K (2160p)'],
            ['1440', '1440p'],
            ['1080', '1080p'],
            ['720', '720p'],
          ]}
        />
        <Select
          label="Shape"
          value={v.aspect}
          onChange={(aspect) => setV({ aspect })}
          options={[
            ['auto', 'Auto (first clip)'],
            ['16:9', 'Landscape 16:9'],
            ['9:16', 'Portrait 9:16'],
            ['1:1', 'Square 1:1'],
            ['4:5', 'Portrait 4:5'],
            ['4:3', 'Classic 4:3'],
          ]}
        />
        <Select
          label="When shapes differ"
          value={v.fit}
          onChange={(fit) => setV({ fit })}
          options={[
            ['contain', 'Fit with bars'],
            ['blur', 'Fit on blurred background'],
            ['cover', 'Fill and crop'],
          ]}
        />
        <Select
          label="Frame rate"
          value={v.fps}
          onChange={(fps) => setV({ fps })}
          options={[
            ['auto', 'Auto (highest clip)'],
            ['24', '24 fps'],
            ['25', '25 fps'],
            ['30', '30 fps'],
            ['50', '50 fps'],
            ['60', '60 fps'],
          ]}
        />
        <Select
          label="HDR"
          value={v.hdr}
          onChange={(hdr) => setV({ hdr })}
          options={[
            ['auto', 'Keep HDR'],
            ['sdr', 'Convert to SDR'],
          ]}
        />
        <Select
          label="Transition"
          value={v.transition}
          onChange={(transition) => setV({ transition })}
          options={[
            ['none', 'Cut'],
            ['fade', 'Crossfade'],
            ['fadeblack', 'Fade through black'],
            ['fadewhite', 'Fade through white'],
            ['dissolve', 'Dissolve'],
            ['smoothleft', 'Smooth slide'],
            ['slideleft', 'Slide left'],
            ['slideup', 'Slide up'],
            ['wipeleft', 'Wipe'],
            ['circleopen', 'Circle open'],
          ]}
        />
      </div>
      {v.transition !== 'none' && (
        <Slider label="Transition length" value={v.transitionDuration} min={0.2} max={3} step={0.05} format={(x) => `${x.toFixed(2)} s`} onChange={(transitionDuration) => setV({ transitionDuration })} />
      )}
      <div class="row">
        <Seconds label="Fade in from black" value={v.fadeIn} onChange={(fadeIn) => setV({ fadeIn: fadeIn ?? 0 })} max={30} />
        <Seconds label="Fade out to black" value={v.fadeOut} onChange={(fadeOut) => setV({ fadeOut: fadeOut ?? 0 })} max={30} />
      </div>
      <Toggle label="Lossless when possible" hint="Join matching clips, or add music, without re-encoding the picture." checked={v.lossless} onChange={(lossless) => setV({ lossless })} />
    </Section>
  );
}
