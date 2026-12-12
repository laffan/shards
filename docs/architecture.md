# Architecture

How the parts of Shards fit together, which outside services they use, and
what is known not to work yet. The recipe format has its own document,
[`recipe-schema.md`](recipe-schema.md).

## Overview

```text
            recipe.json + assets                      recipe.json + assets
                    │                                          │
   ┌────────────────▼──────────────┐          ┌────────────────▼─────────────┐
   │ apps/editor  (webview)        │          │ apps/site  (GitHub Pages)    │
   │  UI · intake host · viewport  │          │  one shard, drag to turn     │
   └──────┬─────────────────┬──────┘          └────────────────┬─────────────┘
          │ invoke / events │                                  │
   ┌──────▼──────────┐      │ uses                             │ uses
   │ src-tauri (Rust)│      ▼                                  ▼
   │ keychain · git  │  packages/intake ──────────▶ packages/shard-core
   │ GitHub · AI     │  analysis, graph,            schema, generation,
   │ ledger · preview│  layout, edit requests       renderer, camera, audio
   └─────────────────┘
```

The editor and the site run the same `shard-core`. A recipe renders the same
shard in both, and on every machine.

## Rendering (`packages/shard-core`)

**Renderer.** three.js `WebGPURenderer` (from `three/webgpu`, r187), with
materials written in TSL (`three/tsl`). The code has no `ShaderMaterial` and no
`onBeforeCompile`. Where WebGPU is missing, the same renderer runs its WebGL 2
backend (`forceWebGL`) with the same TSL graphs. You can force either backend
on the site with `?backend=webgl` or `?backend=webgpu`.

How this was confirmed in the first milestone:

- **WebGPU.** The demo shard was rendered in headed Chromium under Xvfb,
  using SwiftShader's software Vulkan adapter, from several orbit angles.
  The WebGPU and WebGL 2 output matched.
- **WebGL 2.** Rendered in headless Chromium.

All of this was software rendering, so it proves correctness, not speed.
Expect performance on Apple GPUs through Metal to be far better, but it has
not been measured.

Tauri on macOS uses WKWebView. WebKit exposes `navigator.gpu` only on macOS 26
(Tahoe), iOS/iPadOS 26 and later, where it is on by default
([WebKit bug 299510](https://bugs.webkit.org/show_bug.cgi?id=299510);
[web.dev](https://web.dev/blog/webgpu-supported-major-browsers)). The app's
minimum is macOS 12, so on macOS 12–15 the editor and the site run on the
WebGL 2 backend. The status bar shows which backend is in use.

**Three shader tiers**, cheapest first:

1. **Per-material.** Every item's material is a TSL node graph. It covers
   displacement and distortion, item-level pixelation, tearing, and the
   item's camera response. Parameters are uniforms, so dragging a slider
   never recompiles a shader.
2. **Pre-pass.** "Bleed" composites. One item's image leaks into another's
   surface: both are rendered into a render target, and the receiving
   material samples it.
3. **Scene-wide.** A `RenderPipeline` with core lensing, bloom, depth of
   field, chromatic fringing, grain and vignette.

**Shared camera uniforms.** `render/uniforms.ts` holds one set of uniforms
that every material and the post chain read:

- the orbit angles (azimuth, elevation, distance);
- a phase vector;
- angular speed and distance travelled;
- the core's position on screen, its radius and its light.

The orbit controller writes them once a frame.

**What changes the image.** The camera, above all, and a little motion of the
shard's own.
- The view draws a frame when something changes: the camera moves or eases,
  the recipe changes, media finishes loading, the camera flies to or from an
  item (click an item to fly to it, click again to fly back).
- The shard's own motion (`atmosphere.drift`: strands sway, dust floats,
  colored core lights circle; `media.playback` `intermittent` or `loop`:
  videos and sounds play passages) is drawn at up to 30 frames a second, and
  less often when animation frames come late, since the rest of the page
  shares the GPU. With drift 0 and nothing playing, the view draws only on
  change, as before.
- Two views of the same shard: **rendered** (lit, shadowed, post-processed,
  moving) and **flat** (unlit color with a facing-ratio shade, no
  post-processing, still), for quick edits on modest hardware. A flat material
  reuses its full material's color and vertex nodes, so shapes and images
  match; a material whose look comes mostly from emission (the shattered
  screen) gives the flat view its own color node in `userData.flatColor`.
  The editor's viewport toolbar switches between them.
- **Gathering.** A style module with `gathers: true` gives each vertex a
  `home` attribute, its place in the unbroken picture, and blends toward it
  by the item's `gather` uniform (0–1). The view raises `gather` while the
  pointer rests on the item (a raycast at most every 90 ms, mouse only, not
  while dragging), while it is focused, or as the camera comes within about
  2.2 item-widths, and eases it back to 0 otherwise; frames are drawn while it
  moves.
- Rebuilt items are compiled before they are shown (through the scene pass,
  with drawing paused meanwhile: three's compile works in slices between
  frames, and a frame drawn between slices leaves the renderer's state
  wrong), and media loads report progress, so the editor can say what it is
  doing instead of freezing. A video's frame atlas starts as its first frame
  and fills in while it is on screen.
- **Video playback.** Each playing video item has a player of its own (items
  sharing a file play independently), kept in the page two pixels square and
  nearly transparent, because WebKit pauses and stops decoding muted videos
  that are detached or out of view. The texture is not refreshed from
  `requestVideoFrameCallback` (three's default for `VideoTexture`): the view
  marks it for upload when the video's position has moved since the last
  upload (three's WebGL backend uploads video with `texImage2D`, which costs
  a full frame copy each time), and draws at 30 fps while a video is playing
  on screen. While resting, an intermittent video is
  seeked ahead to its next passage, so a passage starts without a seek, and
  it fades in only once a frame has come. A passage ends by the video's own
  position, not by the wall clock, so stalls do not cut it short.
- **Turning on its own.** In the rendered view, after four seconds without
  input, the orbit starts to turn, easing in over three seconds, at `camera.autoRotate` × 0.1 rad/s
  (about a turn a minute at 1). The editor has a switch for it in the
  viewport tools; the site always honours the recipe.
- `camera/response.ts` turns camera pose into the phase every effect reads:
  - `pose` (the default): the phase is a pure function of the current pose, so
    returning to a viewpoint returns to the same image;
  - `accumulate` (a toggle, on the site and in the editor): the phase builds
    up with the distance the camera travels, so a shard you have turned a
    lot looks different from a fresh one.
- Both modes sit behind one interface, so other modes can be added.

**Determinism.** Every procedural choice is drawn from an `sfc32` stream. The
stream is seeded from the recipe seed, the item id, the reroll count and a
purpose label. Editing therefore changes parameters, never stored geometry.
See [Determinism](recipe-schema.md#determinism).

**Capture.** `ShardView.capture({width, height, region, fps})` resizes the
drawing buffer to the output size at pixel ratio 1 and crops the camera
with `setViewOffset` to the chosen region of the view, so a crop is drawn at
full resolution rather than cut from the screen. `grab(ctx)` draws one frame
and copies it into a 2D canvas; `fps` keeps the view drawing at a steady
rate while recording. three's scene pass renders once per node frame, and a
node frame advances only once per animation frame, so a second draw in the
same frame would reuse the earlier scene texture; `grab` and `renderNow`
advance it first (`renderer._nodes.nodeFrame.update()`, a private API, which
is one reason three is pinned). The mixer can be tapped as a
`MediaStreamTrack` (`audio.tap()`) for a recording; muting the speakers does
not mute the tap.

The editor's export (`apps/editor/src/capture.ts`) encodes video with
WebCodecs through [mediabunny](https://github.com/Vanilagy/mediabunny)
(MPL-2.0): H.264 in MP4 where the system can encode it, else HEVC, VP9, AV1
or VP8 (WebM). Each frame is copied to a 2D canvas and handed to the encoder
with an explicit timestamp, rather than recorded with `captureStream` and
`MediaRecorder`, which have produced blank or black video from canvases in
WebKit ([229611](https://bugs.webkit.org/show_bug.cgi?id=229611),
[230613](https://bugs.webkit.org/show_bug.cgi?id=230613)). The video
therefore has exactly 30 frames per second of shard time even if the
machine draws slower. The desktop app saves through a native dialog
(`save_export`); the browser stand-in downloads.

**Network.** `network/layout.ts` places shards on a 2D map (saved `at`
first, the rest on a golden-angle spiral) and derives links between them: a
minimum spanning tree, plus nearest and near-second-nearest neighbours.
`network/map.ts` (`NetworkMap`) draws it on a canvas, with each link as a few
loose fibres and dust drifting along them, and puts a button over each
shard for focus and screen readers. The editor uses it editable, in an
overlay: drag to move, arrow keys to nudge, click to open. The site uses it
for travel: a minimap and a full map, a fade between shards, and
`?shard=<id>` in the address with Back and Forward working.

**Presentation styles.** There are fifteen styles across text, photo, video,
audio and 3D. Each declares its parameters, whether it is anchored to the
item or to the core, and whether it can receive bleed. The editor builds its
inspector from those declarations; see
[Presentation styles](recipe-schema.md#presentation-styles).

## Media analysis (`packages/intake`)

Analysis runs per library item and per media kind. Decoding happens in the
webview (images, video frames, audio, and three.js renders of models) behind
`IntakeHost`. AI calls go through the host to the Rust side.

| Kind | Local, always | AI, when a model is assigned |
| --- | --- | --- |
| text | color words, guessed names | names, colors, mood, themes |
| photo | pixel palette | names, places, faces (count and expression, never identity), mood |
| 3D model | palette of four renders | the vision model on the renders |
| audio | none | transcription with timestamps, then the text model on the transcript |
| video | palette of sampled frames | transcription of its sound; the vision model on frames plus transcript |

Every item then gets an embedding. The API model is used when one is
assigned; otherwise a hashed embedding is computed locally. A step that fails
is logged and skipped, so every item ends up with an analysis, even a partial
one. Analyses are stored by content hash in `library/analysis/`. Analyses
run one at a time; each reports its steps (`onProgress`) and yields to the
page between them, and the library shows the step and a progress bar under
the file's name.

**Connection graph** (`library/graph.json`). Each pair of items is scored on
four signals:

- shared names (weighted Jaccard);
- embedding cosine (only between embeddings from the same model);
- palette closeness (CIEDE2000);
- mood.

Each edge records which signals contributed. The weights and floors are
starting guesses and are stored as parameters.

**First-pass layout.** The layout places related items near each other round
the core. It also suggests styles and writes links and bleeds. Items already
in a shard stay where they are.

**Edit requests.** The AI box sends the recipe and the request to the
`assist` model. The reply is parsed into a whitelisted, clamped set of recipe
operations, so a reply cannot write fields the editor does not know about.

## The editor (`apps/editor`)

### Two halves

The **webview** (`src/`) is plain TypeScript with no framework:

- The UI: projects overlay, shards and library, viewport, inspector, console,
  settings.
- The intake host and the `shard-core` viewport.
- Library items are dragged with pointer events, so the same code works with
  touch. The drag listens on the window, not the row (the library is redrawn
  while files are analysed), the browser's own image drag is turned off, and
  every way a drag can end removes its ghost. A click that is not a drag
  opens the file in the library viewer (`src/ui/viewer.ts`); models there
  turn on `ModelPreview`, a small renderer of their own.
- Each library file lists the shards it is in. Removing a file from the
  library takes it out of every shard first (and out of their undo
  history, since undo cannot bring the file back), saves them, then deletes
  it.
- The viewport has a toolbar (top right: rendered / flat, sound, back to the
  whole shard) and a progress card (bottom) for loading, building and
  compiling.
- The right column is the inspector, with the layers panel at its foot (the
  inspector scrolls underneath): every item in the shard, to select (opens its
  inspector, and turns the shard so it is in view), rename (double-click or
  F2), hide while editing (the eye; not saved, the published shard still
  shows it) or fly to.
- Every border is a splitter, with its position saved.
- The look follows conspiracy's design system:
  - `src/styles/base.css` sets four seed colors per theme (`--bg`, `--fg`,
    `--accent`, `--accent-ink`) and mixes every other color from them with
    `color-mix`.
  - The rest of the styles are split by area: `frame.css` (top bar,
    workspace, status bar, console), `panels.css` (sidebars and inspector) and
    `overlays.css` (projects drawer, dialogs, settings).
  - `src/ui/icons.ts` is an inline SVG icon set; `tooltip.ts` replaces native
    `title` tooltips; `menu.ts` is the popover menu.
  - `dom.ts` builds the shared controls: switches, segmented controls, sliders
    with a filled track, and color fields.

**Rust** (`src-tauri/`) does everything that needs a secret, the disk or the
network:

| Module | Job |
| --- | --- |
| `secrets` | GitHub token and AI keys in the OS keychain, service `app.shards.editor`. No secret is ever sent to the webview, which only learns whether each one is set. |
| `settings`, `store` | `settings.json`, the project registry, safe paths inside a project. |
| `projects` | Create, open, clone, rename, delete; library import (content-addressed); runtime sync. |
| `media` | Finds ffmpeg (`SHARDS_FFMPEG`, beside the app, `PATH`, Homebrew/MacPorts folders) and re-encodes imported videos: at most 960 px on the long side and 30 fps, H.264 with a keyframe every second (the viewer seeks to sample frames), AAC, metadata stripped. Without ffmpeg, videos are imported as they are, with a warning. |
| `gitops` | Status, log, commit-all, pull (fast-forward or clean merge), push, all through libgit2. |
| `github` | Who the token belongs to; create a repository; turn on Pages. |
| `ai/*` | Every AI call, the model catalog with prices, and the spend ledger (`usage.jsonl`). |
| `preview` | The loopback server and the in-app preview webview. |
| `events` | One `log` event that feeds the console. |

Large payloads such as audio for transcription and imported files cross IPC as
raw bytes (`InvokeBody::Raw`), not JSON.

**Importing.** A drop puts a row in the library for every file at once (name
and kind, from the extension; unsupported kinds are logged and skipped).
Files are then imported two at a time, quick kinds first, each through
`library_import_one`, which hashes, copies to a temporary file and (for
video) re-encodes outside the library lock, reporting each stage as a
progress event (`import:<token>`, with a `step`: Reading, Re-encoding,
Copying) that becomes a progress bar under the row. Only adding the entry to
`library/index.json` holds the lock. A finished row turns into its library
entry and is queued for analysis; a failed one says why and can be
dismissed.

### Git and GitHub: what came from gitidor

I reviewed gitidor's Rust side before porting. Its `gitops.rs`, `events.rs`,
`http.rs` and the request and error handling of `github_api.rs` came over with
their rules intact:

- libgit2 is linked, not spawned, so no `git` install is needed and iPadOS
  stays possible.
- Clones are full; libgit2 cannot push from a shallow one.
- Nothing rewrites history or forces anything. Pull fast-forwards or makes a
  clean merge commit; otherwise it stops and names the files.
- The token reaches libgit2 through a credentials callback. It never appears
  in a URL or `.git/config`.

New in Shards:

- `init`, because a project starts as a local repository.
- A commit-everything step: one shard edit touches recipe, library and
  analysis files together.
- Setting `origin`.
- Publish: create the repository, push, then turn on Pages from `main` at the
  root.

Sign-in uses a fine-grained personal access token:
- To push: Contents (read and write).
- To create a repository and turn on its site: also Administration and Pages
  (read and write).

### AI providers

All calls go from Rust with raw HTTPS (`ureq`). Each feature has its own model
in Settings → AI. The defaults are:

| Feature | Default | Why |
| --- | --- | --- |
| `analysis.text`, `analysis.vision`, `assist` | Anthropic, Claude Opus 5.5, effort `medium` | |
| `transcription` | OpenAI `whisper-1` | The only OpenAI transcription model that returns segment timestamps. OpenAI has announced its shutdown for 2027-02-26. The fallbacks are `gpt-transcribe` (timestamps spread by sentence) or local whisper.cpp. |
| `embedding` | OpenAI `text-embedding-3-small` | Anthropic offers no embeddings model. |

Anthropic has no audio input and no embeddings. That is why transcription and
embeddings default to OpenAI, with a local whisper.cpp option and the hashed
fallback.

Anthropic Messages calls:
- `anthropic-version: 2026-10-21`.
- Structured output through `output_config.format` (JSON schema).
- `effort` where the model supports it, and no sampling parameters (the
  2026-10-21 version rejects them).
- Server-side refusal fallbacks are on: `fallbacks: "default"` with the
  `server-side-fallback-2026-07-01` beta.
- `refusal` and `max_tokens` stop reasons are reported as errors.
- The cost is charged to the model that actually answered (`response.model`),
  which differs from the requested model after a fallback.

OpenAI calls:
- Responses API with a strict JSON schema and images as data URLs.
- Multipart transcription.
- The embeddings endpoint.

**Prices** are built into `ai/catalog.rs` and were checked on 2026-12-11. Each
call's cost is worked out from the token counts the provider reports and
appended to the ledger, which Settings → AI totals by feature, by model and by
month. When a provider changes its prices, edit the catalog. Sources:

- [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)
- [OpenAI pricing](https://developers.openai.com/api/docs/pricing)

### Preview

`preview.rs` runs a small HTTP server on `127.0.0.1` on a free port. Each
project's folder is served the way GitHub Pages will serve it:

- Range requests are supported (video seeks need them).
- `.git` is never served.
- Every URL contains a random token made at startup, so other programs on the
  machine cannot read projects by guessing addresses.

The Preview button opens the project's own `index.html` in a child webview
laid over the editor, as conspiracy's in-app browser does. The viewport reads
library media from the same server. The child webview needs Tauri's
`unstable` feature. Links that leave `127.0.0.1` open in the system browser.

### Projects and the runtime

A project is a git repository laid out as its own site:

```text
index.html, runtime/          the site build, copied in by the editor
.nojekyll
shards.project.json
shards/index.json
shards/<id>/recipe.json
library/index.json
library/files/<hash16>.<ext>
library/analysis/<hash16>.json
library/graph.json
```

The editor copies `apps/site`'s build (`index.html` and `runtime/`) into a
project when the project is opened, before each commit, and on publish, so
the published site always matches the editor that made it. The release
build bundles the site as a resource. In development the copy is read from
`apps/site/dist`, or from `SHARDS_SITE_RUNTIME` if that is set.

### The browser stand-in

`pnpm dev:editor` runs the webview in an ordinary browser against
`backend/mock.ts`, an in-memory backend:

- The demo project is read over HTTP. The dev server builds its site the way
  runtime sync does, so Preview works for the demo, but it shows the saved
  files, not unsaved edits.
- There is no keychain, git or network. Commits are simulated.
- AI replies are canned, and transcription and embeddings fall back to the
  local paths.

It exists so the UI can be developed and tested without building Rust.

## Publishing and CI

Publish needs no CI: the project repository is the site, and Pages serves it
from `main` at the root.

This repository's own CI (typecheck, tests, site build) and a workflow that
publishes the demo site are in `ci/github-workflows/`. The session that wrote
them could not push to `.github/workflows/`. To turn them on:

```bash
git mv ci/github-workflows/ci.yml ci/github-workflows/pages.yml .github/workflows/
```

Then set the repository's Pages source to "GitHub Actions".

## Known limits and risks

- **The desktop app has not been launched.** Everything that needs a GUI
  session is untested: the window, the child-webview preview, drag-and-drop
  of paths, dialogs, and keychain prompts. The Rust side passes its tests and
  the UI passes a scripted browser run.
- **Mixed content.** The editor page loads from `tauri://localhost` and reads
  media from `http://127.0.0.1`. Loopback addresses count as "potentially
  trustworthy" under the Mixed Content spec, so WKWebView should allow this,
  but it has not been tried. If it is blocked, the fallback is a custom URI
  scheme with range support.
- **Linux keychain.** `keyring` is built with the kernel keyring, which keeps
  secrets for the login session only. Secret Service is the better backend
  there and is a feature flag away. macOS and Windows use their system
  stores.
- **`whisper-1` is deprecated** (shutdown announced for 2027-02-26). After
  that, timestamps come from whisper.cpp, or are spread by sentence over the
  recording.
- **Provider calls are untested against the live APIs.** The request and
  response code is unit-tested against recorded shapes.
- **Big files.** Imported files go into the project's git history. There is no
  Git LFS yet, and GitHub refuses files over 100 MB.
- The graph weights, the layout and the style suggestions are first guesses,
  to be tuned on real material.
- **Export on the Mac is unverified.** Recording, encoding and the sound
  track were checked in headless Chromium on a software GPU. Whether
  WKWebView copies a WebGPU canvas into a 2D canvas reliably, which encoder
  it offers, and how fast it records have not been tried.

## Decisions made without the "Before you start" section

The brief refers to a "Before you start" section that was not included. These
are the choices made in its place; each is easy to change:

- **Stack.**
  - pnpm workspace and TypeScript throughout.
  - zod for the recipe schema.
  - No UI framework in the editor.
- **Publishing.** Each project is its own repository, published by Pages from
  `main` at the root. There are no build steps on GitHub's side.
- **Media storage.** Library files are content-addressed (the first 16 hex
  digits of SHA-256), so a file imported twice is stored once. Analyses are
  cached by the same hash.
- **Models.** The defaults are in the table above. Models are chosen per
  feature, and spend is tracked per call.
- **GitHub.** Sign-in is by personal access token, not OAuth, so there is no
  client secret to ship.
- **App.** The bundle identifier is `app.shards.editor` and the minimum macOS
  version is 12.
- **No licence file yet.** The demo media are NASA public-domain images and
  recordings.
