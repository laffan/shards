# Shard recipe schema — `shards.recipe/1`

A shard is saved as **one JSON recipe plus its asset files**. The recipe holds
parameters only: each item's presentation style and settings, a random seed,
and the camera-response settings. It never holds generated geometry.

The schema is defined in code in
[`packages/shard-core/src/recipe/schema.ts`](../packages/shard-core/src/recipe/schema.ts)
(zod), and the style parameters in
[`packages/shard-core/src/styles/specs.ts`](../packages/shard-core/src/styles/specs.ts).
This document describes both. `packages/shard-core/test/schema-docs.test.ts`
fails if a top-level field or a style id is missing from this page.

## Determinism

Everything procedural — where a photo tears, how a thorn curls, which way a
string knots, where the glass breaks — is generated from:

- the recipe's `seed` (an unsigned 32-bit integer),
- the item's `id`,
- the item's `reroll` count,
- a fixed label for the purpose (`"thorns"`, `"tear"`, `"pieces"`, …).

These are hashed together (`mixSeed` in `random.ts`) into an independent
`sfc32` stream for each purpose. Streams are forked by name, never drawn in
sequence across items, so:

- adding or removing an item does not move any other item's detail;
- rerolling one item (incrementing its `reroll`) changes that item only;
- the same recipe renders the same shard on every machine, in the editor and on
  the published site.

Editing a shard therefore means changing numbers in this file. The editor's
undo history is a history of recipes.

## File layout

A project (a shard network) is a git repository served by GitHub Pages:

```
index.html, runtime/…       the static site (apps/site's build; the editor copies
                            it in and replaces it whole on every sync)
shards/index.json           which shards exist, in order
shards/<id>/recipe.json     one recipe per shard
library/files/<sha>.<ext>   asset files, named by content hash
library/analysis/<sha>.json per-item AI analysis (intake pipeline)
library/graph.json          connection graph between library items
shards.project.json         project settings (name, editor state)
```

Asset paths in a recipe are resolved **relative to the recipe's own URL**, so
`shards/<id>/recipe.json` refers to `../../library/files/<sha>.jpg`.

`shards/index.json` (`ShardIndex` in `packages/shard-core/src/recipe/project.ts`):

```json
{
  "schema": "shards.index/1",
  "default": "first-light",
  "shards": [
    { "id": "first-light", "title": "First light", "at": { "x": 0, "y": 0 } },
    { "id": "earthrise", "title": "Earthrise", "at": { "x": 1.35, "y": -0.55 } }
  ]
}
```

Each entry's recipe is at `path` relative to the index, by default
`<id>/recipe.json`. The site opens `?shard=<id>` if given, else `default`,
else the first entry.

### The network

`at` is where the shard sits on the network map, in map units (about one
unit between neighbours; y grows downward). It is optional: shards without
one are placed on a spiral round the placed ones, at least 0.8 apart, and
keep that spot until it is saved (`placeShards` in
`packages/shard-core/src/network/layout.ts`). The editor writes `at` when a
shard is dragged on its network map.

Links between shards are not stored; they are derived from the places
(`linkShards`): a minimum spanning tree, so every shard is reachable, plus
each shard's nearest neighbour and its second nearest when that is no more
than 1.3× as far. Each link's strength (0.3–1) falls with its length and
sets how many strands and how much dust the map draws along it. Moving a
shard re-derives the links.

With more than one shard, the site shows a minimap and a map (`N`) for
travelling between them; the address follows as `?shard=<id>`.

## Top level

| field | type | default | meaning |
|---|---|---|---|
| `schema` | `"shards.recipe/1"` | — (required) | schema version; older versions are converted by `migrateRecipe` |
| `id` | id | — (required) | letters, digits, `-`, `_`; ≤ 64 chars |
| `title` | string | `"Untitled shard"` | |
| `description` | string | — | |
| `seed` | uint32 | — (required) | root of every procedural choice |
| `core` | object | see below | the glowing empty centre |
| `thorns` | object | see below | the strands woven round everything, and optional thorns |
| `atmosphere` | object | see below | background, dust, haze, reflections, drift |
| `camera` | object | see below | orbit limits and the camera-response mode |
| `post` | object | see below | scene-wide effects (bloom, depth of field, grain, …) |
| `assets` | map id → asset | `{}` | the files (or inline text) items present |
| `items` | array of item | `[]` | at most 256 |
| `links` | array of link | `[]` | pairs of items tied together |
| `extra` | object | — | free-form data for tools; ignored by the runtime |

Validation also checks: item ids are unique; every item's `asset` exists and
its `style` can present that asset's kind; every bleed target and link end is
another item in the shard; `camera.distance.min ≤ initial ≤ max`.

## `core`

Distances in a shard are measured in **core radii** (except `core.radius`
itself, which is in world units), so a shard scales as one piece.

| field | range | default | meaning |
|---|---|---|---|
| `radius` | > 0, ≤ 4 | `0.32` | world units |
| `color` | `#rrggbb` | `#ffd2a1` | color of the emitted light |
| `intensity` | 0–40 | `6` | brightness; drives bloom |
| `void` | 0–1 | `0.82` | 0: a solid glow; 1: a black centre ringed with light |
| `lensing` | 0–1 | `0.45` | how strongly the core bends what is seen through it |
| `pull` | 0–1 | `0.4` | how strongly items are drawn and stretched toward the core |
| `lights` | array of up to 6 `{color, intensity, distance}` | `[]` | extra colored lights circling the core (see below) |

Each of `core.lights` is a point light that circles the centre on a seeded
orbit, faster with more `atmosphere.drift`; the corona and the haze take on
its color on its side of the core. `color` `#rrggbb`; `intensity` 0–4
(default `1`, relative to the core's own); `distance` 0–6 core radii from the
centre (default `1.4`). Adding or removing a light recompiles every lit
material once; changing one does not.

The schema keeps no link between lights and media: a light's color is just a
color. The editor picks new lights' colors from the palettes of the shard's
photos and videos (their most saturated, most present colors, lifted to the
lightness of a light and kept apart from each other and from the lights
already there), and its *Match the media* button recolors every light the same
way.

## `thorns`

| field | range | default | meaning |
|---|---|---|---|
| `count` | 0–40 | `5` | number of thorns; out-of-range values are clamped and rounded |
| `length` | `[min, max]` core radii | `[1.2, 4.2]` | |
| `thickness` | > 0, ≤ 1 core radii | `0.07` | at the base |
| `curl` | 0–1 | `0.45` | how much thorns bend |
| `barbs` | 0–1 | `0.35` | share of thorns that end in hooked barbs |
| `roughness` | 0–1 | `0.28` | surface roughness |
| `color` | `#rrggbb` | `#1a1412` | |
| `strands` | 0–40 | `5` | long, fine threads woven round the whole shard: one through each item, one through each linked pair, the rest wandering; each a closed loop that sways with `atmosphere.drift` (less near the items it passes through) |
| `strandColor` | `#rrggbb` | `#a08f78` | the strands' own color |
| `strandTint` | 0–1 | `0.6` | how much a strand takes on the color of the photos and videos it passes through (their most characteristic color, found at load) |

## `atmosphere`

| field | range | default | meaning |
|---|---|---|---|
| `background` | `#rrggbb` | `#000000` | |
| `dust` | 0–1 | `0.35` | motes lit by the core |
| `haze` | 0–1 | `0.2` | glow scattered around the core |
| `reflections` | 0–1 | `0.35` | strength of the dim environment glossy surfaces reflect |
| `drift` | 0–1 | `0.5` | motion of the shard's own: strands sway, dust floats, colored lights circle. 0 is still (the shard then changes only when the camera moves or media plays) |

## `camera`

| field | range | default | meaning |
|---|---|---|---|
| `mode` | `pose` \| `accumulate` | `pose` | see *Camera response* |
| `sensitivity` | 0–4 | `1` | global multiplier on every item's `cameraResponse` |
| `fov` | 10–100 | `38` | vertical field of view, degrees |
| `distance` | `{initial, min, max}` | `{4.6, 1.6, 12}` | world units from the core |
| `initial` | `{azimuth, elevation}` radians | `{0.5, 0.18}` | starting view |
| `inertia` | 0–1 | `0.55` | how long a drag keeps turning after release |
| `autoRotate` | 0–1 | `0.3` | how fast the shard turns on its own once no one has touched it for a few seconds; 0 never, 1 about a turn a minute |
| `memory` | 0–1 | `1` | accumulate mode: how much accumulated change is kept as the camera travels (1 keeps all) |

### Camera response

The shard changes only when the camera moves. The mapping from camera to
change sits behind one interface, `CameraResponse` in
`packages/shard-core/src/camera/response.ts`, with two implementations:

- **`pose`** (default) — a pure function of the camera's pose (azimuth,
  elevation, distance). Azimuth enters only through its sine and cosine, so a
  full turn returns exactly to the start. Returning to a viewpoint returns to
  the same shard.
- **`accumulate`** — change builds up with the distance the camera travels
  around the shard, and does not come back when the camera does.

Both produce the same shared uniforms (`ShardUniforms`): orbit angles,
distance, a `phase` vector, angular speed and accumulated travel. Every
material and the scene-wide post-processing read these same uniforms. An
item's `cameraResponse` scales how strongly its material reacts to them,
multiplied by `camera.sensitivity`.

## `post` (scene-wide tier)

| field | range | default | meaning |
|---|---|---|---|
| `bloom.strength` | 0–4 | `0.9` | |
| `bloom.radius` | 0–1 | `0.55` | |
| `bloom.threshold` | 0–4 | `0.6` | luminance where bloom starts |
| `dof.enabled` | bool | `true` | depth of field |
| `dof.focusOffset` | −10–10 | `0` | world units beyond the core's centre where focus sits |
| `dof.range` | > 0 | `2.4` | distance either side of focus that stays sharp |
| `dof.bokeh` | 0–8 | `1.6` | |
| `grain` | 0–1 | `0.18` | film grain (the pattern is fixed; it moves only with the camera) |
| `vignette` | 0–1 | `0.45` | |
| `chromatic` | 0–1 | `0.25` | chromatic fringing, scaled up while the camera turns |
| `exposure` | 0.05–8 | `1` | |
| `toneMapping` | `agx` \| `aces` \| `neutral` | `agx` | |

## `assets`

A map from asset id to:

| field | type | meaning |
|---|---|---|
| `kind` | `text` \| `photo` \| `video` \| `audio` \| `model` | |
| `path` | string | relative to the recipe file; required unless `kind` is `text` with inline `text` |
| `text` | string | inline text (text assets only) |
| `mime` | string | |
| `name` | string | original file name |
| `hash` | string | sha256 of the file, when it came from the library |
| `meta.width`, `meta.height` | number | pixels (photos, video) |
| `meta.duration` | number | seconds (audio, video) |
| `meta.format` | `glb` \| `gltf` \| `fbx` | for models whose path does not say |

## `items`

| field | type | default | meaning |
|---|---|---|---|
| `id` | id | — | stable; part of the item's seed |
| `asset` | id | — | key into `assets` |
| `style` | style id | — | e.g. `photo.torn`; must match the asset's kind |
| `label` | string | — | |
| `reroll` | int ≥ 0 | `0` | bump to regenerate this item's procedural detail only |
| `placement` | object | see below | where it sits around the core |
| `distortion` | 0–1 | `0.35` | **slider 1:** how distorted or fragmented, in the style's terms |
| `cameraResponse` | 0–1 | `0.5` | **slider 2:** how much it changes as the camera orbits |
| `effects` | object | see below | per-material effects common to every style |
| `params` | map | `{}` | style parameters (below); missing keys take the style's default, numbers are clamped |
| `media` | object | — | audio and video playback |
| `hidden` | bool | `false` | |

### `placement`

Spherical coordinates around the core's centre.

| field | range | default | meaning |
|---|---|---|---|
| `azimuth` | radians | `0` | around the vertical axis |
| `elevation` | −π/2–π/2 | `0` | |
| `radius` | > 0, ≤ 12 core radii | `1.6` | distance from the centre |
| `spin` | radians | `0` | rotation about the radial axis |
| `tilt` | −π–π | `0` | lean about the tangent axis |
| `scale` | > 0, ≤ 20 | `1` | size: items out in the shard are scaled whole about their place; rings and knots round the core (`anchor: core` styles) widen their bands instead, and are rebuilt when it changes |
| `facing` | `core` \| `outward` \| `tangent` | `outward` | which way the item's front faces: `outward`, toward a viewer outside, with the core lighting it from behind; `core`, toward the core, showing the viewer its back; `tangent`, edge-on to the core |

### `effects` (per-material tier)

| field | range | default | meaning |
|---|---|---|---|
| `bleed` | array of `{into, amount}` | `[]` | this item's image leaks into item `into`'s surface. Rendered by compositing both into a render target first (pre-pass tier), which the target's material then samples |
| `pixelate` | 0–1 | `0` | item-level pixelation, in the material (never a post-process) |
| `tear` | 0–1 | `0` | seeded tears through the surface that open as the camera moves |

### `media`

| field | range | default | meaning |
|---|---|---|---|
| `playback` | `intermittent` \| `scrub` \| `loop` | `intermittent` | `intermittent`: plays a passage now and then, from a seeded point in the usable span, with rests between; a video shows its frame atlas (chosen by the camera, as in `scrub`) while resting and fades into live playback for a passage. `scrub`: the frame (video) or playback position (audio) is a function of the camera. `loop`: plays continuously |
| `interval` | 2–300 seconds | `14` | `intermittent`: average rest between passages (each drawn 0.55–1.45× this) |
| `length` | 1–120 seconds | `6` | `intermittent`: average passage (each drawn 0.65–1.35× this, within the span) |
| `volume` | 0–1 | `0.8` | |
| `start` | seconds | `0` | start of the usable span |
| `end` | seconds | — | end of the usable span (default: the file's end) |

Browsers start sound only after a click or key press, so a shard is silent
until then; videos play muted until sound has started.

## `links`

`{ a, b, strength }`: two items tied together. The runtime draws strands
between them and couples their distortion fields so they move as one. The
intake layout writes these from the connection graph.

## Presentation styles

Each style is a module in `packages/shard-core/src/styles/`. Parameters are
listed as `key` (type, range, default). Sizes are in core radii, like
everything else in a recipe.

Styles are anchored one of two ways:

- **at the item** (`photo.*`, `video.*`, `text.pages`, `model.distort`,
  `model.invert`, `model.shatter`): the object sits at the placement point
  and is turned by `facing`;
- **on the core** (`text.knot`, `text.ribbon`, `text.ticker`, `audio.*`,
  `model.repeat`): the object circles the core; its axis points along the
  placement direction (azimuth, elevation), `spin` turns it about that axis,
  `tilt` leans it, and the placement `radius` sets how far out it circles.

Every style can bleed into another item, but only text, photo and video
styles show what bleeds into them; audio and model styles ignore incoming
bleed. Both facts are data on each style's spec (`anchor`, `takesBleed`), so
the editor and the intake layout read them without loading the renderer.

### Text

- **`text.knot`** — Knotted string. One looping line of text that circles the
  core and ties itself in a knot. *Distortion:* how loose and tangled the knot
  is. Params: `p` (int 1–7, 2), `q` (int 1–9, 3), `repeats` (1–8, 2; times
  the whole text runs along the string, which loops round the knot as often as
  that needs, up to ten laps; a short text repeats until the knot closes),
  `height` (0.1–1.2, 0.45), `font` (`serif`|`mono`|`hand`, serif),
  `ink` (color, #f3e6cf), `glow` (0–1, 0.15).
- **`text.ribbon`** — Ribbon. Text printed along a twisting paper ribbon.
  *Distortion:* crinkle and ragged edges. Params: `width` (0.2–2, 0.7),
  `twist` (0–6, 1.5), `sweep` (0.15–1, 0.6), `font`, `paper` (#e9e0cf),
  `ink` (#1b1510).
- **`text.ticker`** — Ticker tape coiling round the core and out from it,
  its face turned outward. *Distortion:* unspooling and kinks. Params: `turns`
  (0.5–6, 2.2), `width` (0.1–1, 0.45), `rise` (0–2, 0.7; climb per turn, in
  tape widths), `paper` (#efe9d8), `ink` (#141414).
- **`text.pages`** — Pages. The text split across torn pages scattered round
  the item like leaves, more pages than asked where that keeps each under 45
  words. *Distortion:* crumpling and tearing. Params: `pages` (int 1–24, 6),
  `size` (page height, 0.4–4, 2.2), `spread` (0–1, 0.4), `font`, `paper` (#ebe3d2),
  `ink` (#20160f).

  Text on strips, tapes and pages is laid out so it reads left to right and
  upright from wherever it is seen, and type is sized to fill the page.

### Photos

- **`photo.torn`** — Torn pieces with white fibrous edges pasted together as a
  loose assemblage. *Distortion:* more, smaller pieces pulled further apart.
  Params: `pieces` (int 1–24, 6), `spread` (0–1, 0.35), `curl` (0–1, 0.35),
  `edge` (0–1, 0.5), `gloss` (0–1, 0.3), `backlight` (0–1, 0.45).
- **`photo.crumpled`** — Crumpled and half flattened. *Distortion:* crease
  depth. Params: `creases` (int 2–48, 16), `gloss` (0–1, 0.45),
  `backlight` (0–1, 0.3), `fold` (0–1, 0.3).
- **`photo.glitch`** — Digital distortion: slices and blocks that slip, channels
  pulled apart, assembled in layers. *Distortion:* how far things slip.
  Params: `slices` (int 2–64, 18), `blocks` (0–1, 0.4), `split` (0–1, 0.35),
  `scanlines` (0–1, 0.25), `arrangement` (`stack`|`fan`|`scatter`, stack).

### Video

- **`video.glass`** — A screen that has shattered: the video plays on the
  front of the shards, each carrying its own piece of the frame at the
  frame's own size and orientation, so the pieces read as one picture hanging
  a little apart. *Distortion:* how shattered: more shards, further apart.
  Params: `shards` (int 3–48, 14), `spread` (0–1, 0.45, how far the pieces
  have come apart), `thickness` (0.01–0.3, 0.06), `glow` (0–2, 1, the
  screen's brightness), `roughness` (0–1, 0.12, frost over the picture),
  `tint` (#dfeef0, the broken edges). Older recipes' `ior` and `throw` are
  ignored.
- **`video.distressed`** — Projected onto torn fragments and damaged like old
  film. *Distortion:* damage. Params: `fragments` (int 1–24, 5),
  `scratches` (0–1, 0.5), `burn` (0–1, 0.3), `weave` (0–1, 0.4),
  `grade` (`warm`|`cold`|`bleach`, warm).

Shattered screens (`video.glass`, `video.distressed`) and torn photos
(`photo.torn`) **gather**: when the pointer rests on one, when it is focused,
or when the camera comes within about two item-widths of it, its pieces ease
most of the way back toward the unbroken picture (about 70% for screens, 65%
for torn photos), and drift apart again when the camera leaves. Nothing about
this is stored in the recipe.

### Audio

- **`audio.thorns`** — The waveform as a crown of thorns: loudness becomes spike
  length. *Distortion:* jaggedness. Params: `spikes` (int 16–512, 160),
  `reach` (0.1–3, 1.1), `ring` (0.2–3, 1.05), `color` (#c9b8a6), `glow` (0–1, 0.25).
- **`audio.ring`** — Waveform bands orbiting the core like a damaged groove.
  *Distortion:* tangle. Params: `bands` (int 1–6, 3), `width` (0.04–1.2, 0.25),
  `amplitude` (0–1.5, 0.5), `color` (#e8d9c4), `glow` (0–1, 0.6).

### 3D models (glb, gltf, fbx)

- **`model.repeat`** — Repeated in a ring, helix or scatter. *Distortion:* how
  much copies differ. Params: `copies` (int 2–48, 9),
  `arrangement` (`ring`|`helix`|`scatter`, ring), `falloff` (0–1, 0.4).
- **`model.distort`** — Stretched toward the core, melted, noise-displaced.
  Params: `stretch` (0–1, 0.4), `melt` (0–1, 0.3), `scale` (0.2–8, 2),
  `surface` (`original`|`clay`|`chrome`|`glass`, original).
- **`model.invert`** — Inside out: mirrored, inner faces shown, colors negated.
  Params: `mirror` (`x`|`y`|`z`|`xyz`, x), `negative` (0–1, 0.7), `hollow` (0–1, 0.6).
- **`model.shatter`** — Cut into slices that drift apart. Params:
  `slices` (int 2–24, 7), `axis` (`radial`|`planar`, planar), `gap` (0–1, 0.35).

## Example

```json
{
  "schema": "shards.recipe/1",
  "id": "harbour",
  "title": "Harbour, 1994",
  "seed": 2654435769,
  "camera": { "mode": "pose" },
  "assets": {
    "a1": { "kind": "photo", "path": "../../library/files/3f2c….jpg", "meta": { "width": 1600, "height": 1067 } },
    "a2": { "kind": "text", "text": "the ferry from Trapani takes an hour" }
  },
  "items": [
    {
      "id": "it1", "asset": "a1", "style": "photo.torn",
      "placement": { "azimuth": 0.4, "elevation": 0.2, "radius": 2.1 },
      "distortion": 0.5, "cameraResponse": 0.7,
      "effects": { "bleed": [{ "into": "it2", "amount": 0.3 }], "pixelate": 0, "tear": 0.2 },
      "params": { "pieces": 8 }
    },
    { "id": "it2", "asset": "a2", "style": "text.knot", "params": { "p": 2, "q": 5 } }
  ],
  "links": [{ "a": "it1", "b": "it2", "strength": 0.6 }]
}
```

Fields left out take their defaults; `parseRecipe` fills them in.
