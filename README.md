# Dynamic

A mobile-first PWA for stitching videos and audio together at full quality.

**Live:** https://dynamic.reloru.workers.dev (needs the access code; add it to your home screen for the app experience)

## What it does

- **Stitch videos and photos** into one video, in any order, with trims, per-clip volume, mute and rotation.
- **Stitch audio**: songs, recordings, voice notes, or the sound from videos, with optional crossfades.
- **Video → audio**: extracts the original audio stream untouched (for example AAC into `.m4a`), or converts to MP3 / WAV / FLAC / ALAC / Opus.
- **Picture + audio → video**: a still (or a slideshow) that lasts exactly as long as the audio.
- **Music and voice-over** over videos: mix or replace the clips' sound, loop, offset, trim, fade, duck under speech.
- **Pictures on top**: logos, watermarks or photos with position, size, opacity and a time range (PNG transparency kept).
- Output shape (16:9, 9:16, 1:1, 4:5, 4:3) with letterbox, blurred background or crop; resolution up to 4K; frame rate; 10 transitions; fades; loudness normalisation.
- **File details** on every clip: length, resolution, frame rate (constant or variable), codec, HDR, bitrate, audio format and size — read from the file's index on the phone, so it works for multi-GB and HEVC files instantly.
- **Preview** plays the whole timeline on the phone before rendering (trims, picture durations, music offset/loop/fades, overlays, shape, approximate transitions), with a timeline bar and buttons to set the clip start/end, music start/stop and overlay show/hide at the playhead.

### Quality

- **Lossless when possible.** Matching clips are joined with stream copy (no re-encode at all); adding music to a video copies the picture and only encodes the new audio; extracting audio copies the original stream.
- When re-encoding is needed: H.264 CRF 16 (`slow` preset up to 1080p60) or 10-bit HEVC CRF 18, AAC 320 kbps. "High" quality uses CRF 20 / 22 for smaller files.
- **HDR is kept.** iPhone HLG (and HDR10) footage is rendered as 10-bit HEVC with BT.2020 tags; SDR clips are converted into the HDR output. Choosing H.264 or "Convert to SDR" tone-maps instead.
- Lossless audio sources default to FLAC (24-bit when the source is 24-bit).

## How it works

```
iPhone / browser ──chunked upload (32 MiB parts)──▶ Worker ──▶ R2 (uploads/, kept 3 days)
       │                                              │
       └── POST /api/jobs ──▶ Renderer Durable Object (one per job, holds state)
                                   │ starts
                                   ▼
                    Container: Node + ffmpeg 7.1 (4 vCPU, 12 GiB)
                    fetches inputs, probes, plans, encodes, uploads result
                    via http://api.internal (handled by the Worker, scoped to that job)
                                   │
                                   ▼
                    R2 outputs/ (kept 7 days) ──▶ /api/files/… (Range support for playback)
```

- `web/` — Preact PWA (Vite + vite-plugin-pwa). Uploads resume after the app is closed (progress kept in IndexedDB).
- `worker/` — Worker API (auth, uploads, jobs, downloads) and the `Renderer` Durable Object / container class.
- `container/` — the renderer: TypeScript run directly by Node 22, `plan.ts` turns a project into one ffmpeg command.
- `shared/spec.ts` — the project format and its validation, shared by all three.

## Using it on iPhone

1. Open the URL in Safari, enter the access code, then Share → **Add to Home Screen**.
2. Pick files with **Choose File** (the Files app) for untouched originals; the Photos picker can hand over a compressed copy.
3. After rendering, tap **Save**: in the home-screen app it opens the share sheet (“Save Video” → Photos, “Save to Files”); in Safari it downloads to Files.
4. Compare a clip's details (tap it in the editor) with the original's info in Photos (swipe up) to spot a compressed copy.

## Development

```sh
npm ci
npm run check            # typecheck + unit tests + web build
npm run test:container   # renderer tests inside the Docker image (real ffmpeg)
npm run build && npx wrangler dev   # full stack locally; needs Docker and a .dev.vars with ACCESS_CODE=...
BASE=http://127.0.0.1:8787 CODE=... node scripts/e2e.mjs   # API end-to-end check
```

## Deploy

Pushing to `main` runs `.github/workflows/deploy.yml`: the CI checks, then `wrangler deploy`, which builds the renderer image on the runner and deploys the Worker, Durable Object and container. It uses the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets.

One-time setup (already done): R2 bucket `dynamic-media` with lifecycle rules (`uploads/` 3 days, `outputs/` 7 days), and the Worker secret `ACCESS_CODE` (`npx wrangler secret put ACCESS_CODE`; changing it signs every device out).

## Costs

Runs on the Workers Paid plan. Each render starts one `standard-4` container (4 vCPU, 12 GiB). The plan includes 25 GiB-hours of container memory a month, which is about 2 hours of render time on this instance size; after that it is roughly $0.11 per hour for memory plus CPU at $0.072 per vCPU-hour of actual use. R2 storage stays small because files expire after 3–7 days.

## License

MIT
