# Dynamic — notes for Claude

Mobile-first PWA that stitches video/audio with ffmpeg in Cloudflare Containers. See README.md for the feature list and architecture diagram.

## Layout

- `shared/spec.ts` — `Project` format + `validateProject()` (the Worker validates every job with it). Change the spec here first; web, worker and container all import it.
- `worker/index.ts` — API router (`/api/*`), uploads (R2 multipart, 32 MiB parts), jobs, file downloads with Range.
- `worker/renderer.ts` — `Renderer` Durable Object = one render job + its container. Also the container's storage API (`http://api.internal`, outbound handler).
- `worker/auth.ts` — access-code login; cookie is an HMAC keyed by `ACCESS_CODE`. Non-GET API calls need header `x-dynamic: 1`.
- `container/src/` — renderer (TypeScript executed directly by Node 22 type stripping; erasable syntax only — no enums, no parameter properties, `import type` for types). `plan.ts` builds the ffmpeg command; `job.ts` runs download → probe → plan → encode → upload.
- `web/src/` — Preact app. `state.ts` is the store (draft persisted in IndexedDB; File objects live only in memory in `files`; `assetUrl()` falls back to `/api/uploads/:id/file` after a reload). `lib/api.ts` has the resumable uploader. `lib/mp4.ts` reads duration/fps/codec/HDR from the MP4/MOV index (same approach as GitFrame's `readFrameTiming`), tested in `container/test/mp4meta.test.ts`. `lib/timeline.ts` mirrors the planner's timing rules for the preview (`ui/Preview.tsx`) — keep the two in sync.

## Checks (run before every PR; CI runs the same)

```sh
npm run typecheck        # three tsconfigs: worker+shared, web, container
npm test                 # shared/*.test.ts + worker/*.test.ts (node --test)
npm run build            # web → web/dist (served as Workers static assets)
npm run test:container   # builds container image, runs container/test/*.test.ts with real ffmpeg (~1–2 min)
```

Full local stack: start Docker (`dockerd &` in a cloud session), put `ACCESS_CODE=...` in `.dev.vars`, `npm run build && npx wrangler dev`, then `BASE=http://127.0.0.1:8787 CODE=... node scripts/e2e.mjs`. Restart `wrangler dev` after rebuilding `web/dist` or it serves stale assets. The same script works against production.

## Deploy

- Push/merge to `main` → `.github/workflows/deploy.yml` → CI checks → `wrangler deploy --var BUILD_SHA:<sha>` (builds the image with the runner's Docker). Uses repo secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
- Verify a deploy: `curl https://dynamic.reloru.workers.dev/api/health` shows the deployed `sha`. The container image rolls out progressively after that (a few minutes); jobs started meanwhile can run on the previous image. Check `GET /accounts/$CLOUDFLARE_ACCOUNT_ID/containers/applications/<id>/rollouts` shows the newest rollout `completed` before testing renderer changes live.
- Worker secret `ACCESS_CODE` lives only in Cloudflare (`npx wrangler secret put ACCESS_CODE`). Unset = API refuses everything.
- R2 bucket `dynamic-media`; lifecycle rules expire `uploads/` after 3 days and `outputs/` after 7 days.

## Conventions and gotchas

- Register outbound handlers by assignment after the class (`Renderer.outboundByHost = {...}`), not as a `static` class field: a class field bypasses the library's setter and the container's requests silently go to the internet.
- Container outbound request bodies are capped at 100 MiB → the container uploads its output in 64 MiB parts. R2 multipart parts must be equal size except the last.
- The Worker entry module may only export handlers/classes (no plain constants).
- ffmpeg 7 writes the output's colour tags (`colr` box) from the frames, not from `-color_*` options, so the planner ends every re-encode with `setparams`. Tests assert the `colr` values.
- In the iPhone home-screen app, opening a file URL shows it full screen with no way back, so Save there goes through `navigator.share` (two taps: load, then share — Safari needs the tap for `share()`). The load is done in 2 MB Range requests, 3 at a time, each retried; one long download stalled on a weak mobile link.
- File responses (`serveObject`) are `cache-control: no-store` and ignore conditional headers: a 304 to a Range request, or Safari reusing a cached partial copy, leaves the player/download stuck.
- Video results get `poster.jpg` (written by the container via `PUT /output/poster`); the result player uses it with `preload="none"` so it doesn't download the video in competition with Save.
- The service worker uses `registerType: 'prompt'`: the app checks for updates when it becomes visible and shows a Reload banner (never auto-reloads mid-upload). Home shows `Version <sha>` from `GITHUB_SHA` at build time.
- Workers Logs (observability) record request headers, status and outcome; query them with the telemetry API (`/workers/observability/telemetry/query`) to see what a phone actually requested.
- The preview routes all media through Web Audio (iOS ignores `volume`) and unlocks its element pool with play()/pause() inside the first tap.
- `Renderer.sleepAfter` is 3 min; the container posts progress about every second, and each post renews the timeout.
- Quality rules: prefer stream copy (lossless path) whenever the edit allows; re-encode at CRF 16 H.264 / CRF 18 HEVC 10-bit, AAC 320k; keep HDR (HLG/PQ) in HEVC; tone-map with zscale + `tonemap=mobius` at npl=100 when SDR output is chosen.
- Every planner change needs a case in `container/test/render.test.ts` (fixtures are generated with lavfi in `helpers.ts`).
- Base image comes from `mirror.gcr.io` (Docker Hub pulls get rate-limited from cloud sessions).
- Instance type `standard-4`, `max_instances` 3; jobs queue (state `queued`) when all are busy.
