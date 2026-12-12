# Shards

An experimental interface for collecting and showing memories. A **shard** is
a set of media items (text, photos, video, audio, 3D models) gathered round a
glowing, empty core. The items distort one another's playback and display,
and the shard changes as the camera moves round it.

This repository holds the runtime, the published site, and the desktop editor.
Networks of shards come later; this first pass is about the single shard.

## Repository

| Path | What it is |
| --- | --- |
| `packages/shard-core` | The runtime: the recipe schema, deterministic generation, presentation styles, the renderer (three.js `WebGPURenderer` with TSL; WebGL 2 fallback), camera response, audio. |
| `packages/intake` | Media analysis: the analysis schema, palettes, the connection graph, the first-pass layout, and AI edit requests. It runs in the editor's webview; its AI calls go to the editor's Rust side. |
| `apps/site` | The static site (GitHub Pages). It loads `shards/index.json` and one recipe through `shard-core`. |
| `apps/editor` | The Tauri 2 editor (macOS first). `src/` is the webview UI; `src-tauri/` is the Rust side: keychain, git, GitHub, AI calls, spend ledger, the local preview server. |
| `examples/demo-project` | A project in the layout the editor writes, with NASA public-domain media. The site uses it in development. |
| `docs/` | [`recipe-schema.md`](docs/recipe-schema.md) (the recipe format) and [`architecture.md`](docs/architecture.md) (how the parts fit, provider notes, known limits). |
| `ci/github-workflows/` | CI and Pages workflows, waiting to be moved to `.github/workflows/` ([why](ci/github-workflows/README.md)). |

## Running

You need Node 20.11 or later and pnpm 10 (`corepack enable`). For the desktop
app you also need Rust (stable) and, on macOS, the Xcode command line tools.

The editor re-encodes imported videos with ffmpeg if it can find it (no
larger than 960 px on the long side, at most 30 fps, H.264 with a keyframe
every second, AAC sound), which keeps projects small and lets the shard seek
quickly. It looks beside the app, on `PATH`, and in the usual Homebrew,
MacPorts and system folders; `SHARDS_FFMPEG` names a binary or, set to `off`,
turns this off. ffmpeg is not bundled: without it videos are copied as they
are, and the editor says so once.

```bash
pnpm install
```

The site, with the demo project, at http://localhost:5173:

```bash
pnpm dev:site
```

The desktop editor. This builds the site first, because each project gets a
copy of it:

```bash
pnpm tauri dev
```

The editor in a plain browser, at http://localhost:1420. It runs against an
in-memory stand-in for the Rust side: there is no keychain, git or real AI,
and "AI" replies are canned. It is for working on the UI:

```bash
pnpm dev:editor
```

A release build of the app (`apps/editor/src-tauri/target/release/bundle/`):

```bash
pnpm tauri build
```

Checks:

```bash
pnpm typecheck
```

```bash
pnpm test
```

```bash
cd apps/editor/src-tauri && SHARDS_SECRETS=memory cargo test
```

`SHARDS_SECRETS=memory` keeps the tests away from the real keychain.

## Using the editor

1. Open the projects list (☰, top left), name a project, and press Add.
   Each project is a git repository that is also a publishable site.
2. Drag files onto the library (bottom left), or press + there. Every file
   appears at once with its name and kind; copying, re-encoding (videos)
   and analysis show as a progress bar under the name, so the editor stays
   usable while they run. Files are analysed with AI as they arrive if a
   model and key are set in Settings → AI; colors and an index are made
   either way.
   - Click a file to open it in the viewer: the picture, a player, the
     text, or the model on a turntable, with its analysis. ← and → step
     through the library.
   - The shards a file is in are listed under its name; click one to open
     that shard.
   - Remove from library (the ⋯ menu, or the viewer) also takes the file
     out of every shard it is in, after asking.
3. Drag library items onto a shard in the list or onto the viewport, or press
   Add. New items are placed round the core from the connection graph.
4. Click an item in the viewport, or in the layers list under the
   inspector, to change its style, distortion, camera response and playback.
   Clicking an item also flies the camera to it; click it again, press Esc
   or use "Whole shard" (top right) to fly back. You can also type a request
   into the AI box, for example "more strands, calmer".
   - Layers: clicking a name turns the shard so the item can be seen;
     double-click it (or press F2) to rename the instance; the eye hides an
     item for this session only, without changing the recipe.
   - Size, in the inspector, scales an item up or down so it takes more or
     less of the shard; `[` and `]` do the same for the selected item.
   - Shattered videos and torn photos pull their pieces most of the way
     back together while the pointer rests on them, while they are
     selected, or when the camera comes close.
   - Colored lights (inspector, with nothing selected): a new light takes
     its color from the shard's photos and videos; "Match the media"
     recolors them all.
   - Top right of the viewport: sound on or off, Rendered or Flat, and
     turning on its own. Flat draws every item with its image but no
     lighting, shadows, bloom or motion, which is much cheaper; switch back
     to Rendered to see the finished shard. When turning is on, the shard
     starts to turn slowly a few seconds after you stop moving it; each
     shard's speed is "Turns on its own" in its camera settings.
   - Top left of the viewport: Export and Network.
     - Export → Picture saves a PNG or JPEG at a preset or any size up to
       8192 px a side. A frame over the viewport shows what will be kept:
       drag its edges to move it and its corners to resize it, or use the
       Frame slider; "Whole view" resets it.
     - Export → Video records a number of seconds (1–120) at 1080p (wide,
       square or tall), 30 fps, with sound if you ask for it, through the
       same frame. It saves MP4 (H.264) where the system can encode it,
       else WebM. "Stop and save" ends it early.
     - Network (`N`) shows the project's shards as a map, loosely joined by
       strands. Drag a shard to move it (arrow keys nudge the focused one),
       click one to open it, drag the background to pan and scroll to zoom.
       Places are saved in `shards/index.json`.
   - Loading media, preparing shaders and other slow steps show a progress
     card over the viewport.
5. Preview shows the project's own site, served locally. Commit records the
   change. Publish creates a GitHub repository and turns on Pages; after
   that, the same button pushes `main`.

Settings (bottom right) holds appearance, the git identity and GitHub token,
the AI keys, a model per feature, and the spend so far.

## Status

These have been run and checked:

- The site renders the demo shard on WebGPU and on the WebGL 2 fallback.
  WebGPU was checked on a software adapter only (see the architecture doc).
- All workspace tests pass: shard-core 45, intake 50, editor 7, Rust 28.
  `cargo clippy` reports no warnings. The Rust tests include re-encoding a
  generated 1280×720, 60 fps clip with the system ffmpeg.
- The editor UI, run in a browser against the stand-in backend, passed a
  scripted pass. The pass covered:
  - importing and analysing every media kind;
  - building the graph and laying out a seven-item shard;
  - picking items in the viewport;
  - slider edits, undo, the AI box, commit, settings and the preview.
- A second scripted pass, in the same setting, covered:
  - dragging library items onto the viewport, including the drag label
    clearing after the drop, and the progress card;
  - the Flat and Rendered views;
  - flying to an item and back by clicking, and from the layers list;
  - hiding and renaming in the layers list;
  - the text styles (pages, ticker, knot) close up;
  - the view turning with a held drag, frame by frame;
  - picking an item in the layers list when it is behind the core;
  - the library viewer for a photo, a sound, a model, a video and a text,
    and stepping through it with the arrow keys;
  - removing a file that a shard uses.
  Timings from it are not meaningful: the browser drew with a software GPU,
  far slower than any real one.
- A third pass, in the same setting, covered:
  - picture export at a free crop and at 4K, compared pixel for pixel with
    the same crop of the screen, in Flat and Rendered;
  - video export to an H.264 MP4 with an Opus sound track (a few frames
    only: the software GPU draws a 1080p frame in about 0.8 s);
  - moving and resizing the crop frame, and the size presets;
  - the shard turning on its own when idle, and the switch for it;
  - changing an item's size without rebuilding it;
  - the network map in the editor (dragging a shard, opening one) and on
    the site (the minimap, travelling to a shard, and back with the
    browser's Back).
- A fourth pass, in the same setting, covered:
  - import rows appearing at once for a mixed drop, with their stages and
    progress (the import itself stubbed to be slow, since the stand-in
    backend has no ffmpeg), a failed import, and an unsupported file;
  - analysing a three-minute video with the view paused: the page's
    longest frame gap was 67 ms;
  - the shattered screen and the torn photo apart and gathered, in Flat and
    Rendered, and gathering on hover.

These are written but have not been run:

- The desktop app itself. No GUI session was available here, so nothing that
  needs Tauri has been exercised: the child-webview preview, drag-and-drop of
  file paths, the keychain on macOS, dialogs, and the Rust side of import
  progress (re-encoding and copying stages). Whether the video stall seen on
  the Mac is gone has to be checked there.
- Sound. Intermittent playback of audio and of video sound was checked only
  by its scheduling tests; nothing here could listen. The sound track of an
  exported video was present but not checked for length or sync.
- Export in WKWebView. Recording speed, the encoder the Mac picks, copying a
  WebGPU canvas into the recording, and the save dialog have not been run on
  a Mac.
- Live calls to Anthropic, OpenAI and GitHub. The request and response
  handling is unit-tested against recorded shapes, not against the live APIs.

## Notes on the brief

- The brief refers to a "Before you start" section that was not in the text
  I received. Where it might have set conventions, I chose; the choices are
  listed in [the architecture doc](docs/architecture.md#decisions-made-without-the-before-you-start-section).
  If that section exists, send it and I will reconcile.
- `WebGPURenderer` is confirmed as the renderer (first milestone). It needs no
  `ShaderMaterial` or `onBeforeCompile`, and its WebGL 2 fallback runs the
  same TSL materials.
- iPad: nothing is built for it, and nothing rules it out. git goes through
  libgit2 (no child processes); the UI uses pointer events and touch-sized
  targets.
