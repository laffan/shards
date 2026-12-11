/**
 * The published site. Loads `shards/index.json`, then the chosen shard's
 * recipe and assets, through the same runtime the editor uses.
 *
 * URL options: `?shard=<id>` picks a shard; `?backend=webgl` (or `?webgl`)
 * forces the WebGL 2 fallback; `?backend=webgpu` refuses the fallback.
 */
import { type Backend, ShardView, parseIndex, parseRecipe, recipePath } from '@shards/core';
import * as TSL from 'three/tsl';
import * as THREE from 'three/webgpu';

const params = new URLSearchParams(location.search);
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const status = $('status');

async function fetchJson(url: URL): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url.pathname}: ${res.status} ${res.statusText}`);
  return res.json();
}

function requestedBackend(): 'auto' | Backend {
  if (params.has('webgl')) return 'webgl';
  const b = params.get('backend');
  return b === 'webgl' || b === 'webgpu' ? b : 'auto';
}

async function main(): Promise<void> {
  status.textContent = '';
  const indexUrl = new URL('shards/index.json', location.href);
  const index = parseIndex(await fetchJson(indexUrl));
  const wanted = params.get('shard') ?? index.default ?? index.shards[0]?.id;
  const entry = index.shards.find((s) => s.id === wanted) ?? index.shards[0];
  if (!entry) {
    status.textContent = 'No shards yet.';
    return;
  }
  const recipeUrl = new URL(recipePath(entry), indexUrl);
  const recipe = parseRecipe(await fetchJson(recipeUrl));

  const view = await ShardView.create({
    container: $('stage'),
    backend: requestedBackend(),
    media: { baseUrl: recipeUrl.href },
  });
  document.documentElement.dataset.backend = view.backend;
  view.on('itemError', ({ id, error }) => console.warn(`item ${id} could not be shown:`, error));
  view.on('busy', (state) => {
    status.textContent = state ? `${state.label}${state.total ? ` ${Math.round((Math.min(state.done, state.total) / state.total) * 100)}%` : '…'}` : '';
  });

  document.title = recipe.title ? `${recipe.title} · Shards` : 'Shards';
  $('title').textContent = recipe.title;
  $('description').textContent = recipe.description ?? '';
  const caption = $('caption');
  caption.hidden = !recipe.title;
  // The caption fades once the shard has been turned a little (frames are
  // also drawn while it moves by itself, so count camera travel, not frames).
  let start: { azimuth: number; elevation: number } | null = null;
  const fade = view.on('frame', ({ pose }) => {
    start ??= { azimuth: pose.azimuth, elevation: pose.elevation };
    if (Math.abs(pose.azimuth - start.azimuth) + Math.abs(pose.elevation - start.elevation) > 0.6) {
      caption.classList.add('faded');
      fade();
    }
  });
  view.on('focus', ({ id }) => {
    if (id) caption.classList.add('faded');
  });

  const mode = $<HTMLButtonElement>('mode');
  const sound = $<HTMLButtonElement>('sound');
  const showMode = () => {
    mode.textContent = view.mode === 'pose' ? 'pose' : 'accumulate';
    mode.setAttribute('aria-pressed', String(view.mode === 'accumulate'));
  };
  const toggleMode = () => {
    view.setMode(view.mode === 'pose' ? 'accumulate' : 'pose');
    showMode();
  };
  let muted = true;
  view.audio.setMuted(true);
  const toggleSound = async () => {
    muted = !muted;
    await view.audio.enable();
    view.audio.setMuted(muted);
    sound.textContent = muted ? 'sound off' : 'sound on';
    sound.setAttribute('aria-pressed', String(!muted));
  };
  mode.onclick = toggleMode;
  sound.onclick = () => void toggleSound();
  window.addEventListener('keydown', (e) => {
    if (e.key === 'm' || e.key === 'M') toggleMode();
    if (e.key === 's' || e.key === 'S') void toggleSound();
    if (e.key === 'Escape') view.unfocus();
  });
  const hasSound = recipe.items.some((i) => ['audio', 'video'].includes(recipe.assets[i.asset]?.kind ?? ''));
  sound.hidden = !hasSound;
  $('controls').hidden = false;

  await view.setRecipe(recipe);
  showMode();
  // For tests and the editor's preview: the view, once ready.
  (window as unknown as { shard?: ShardView }).shard = view;
  // `?debug` exposes three.js and TSL for poking at materials from the console.
  if (params.has('debug')) Object.assign(window, { TSL, THREE });
  document.documentElement.dataset.ready = 'true';
}

main().catch((error) => {
  console.error(error);
  status.textContent = error instanceof Error ? error.message : String(error);
  document.documentElement.dataset.ready = 'error';
});
