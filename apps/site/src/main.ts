/**
 * The published site. Loads `shards/index.json`, then the chosen shard's
 * recipe and assets, through the same runtime the editor uses. With more than
 * one shard, a small map in the corner opens the network: choosing a shard
 * there travels to it without reloading the page.
 *
 * URL options: `?shard=<id>` picks a shard; `?backend=webgl` (or `?webgl`)
 * forces the WebGL 2 fallback; `?backend=webgpu` refuses the fallback.
 */
import { type Backend, type IndexEntry, NetworkMap, type Recipe, ShardView, parseIndex, parseRecipe, recipePath } from '@shards/core';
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  status.textContent = '';
  const indexUrl = new URL('shards/index.json', location.href);
  const index = parseIndex(await fetchJson(indexUrl));
  const find = (id: string | null) => index.shards.find((s) => s.id === id);
  const first = find(params.get('shard')) ?? find(index.default ?? null) ?? index.shards[0];
  if (!first) {
    status.textContent = 'No shards yet.';
    return;
  }

  // Asset paths are relative to the shown recipe's own URL, which changes on travel.
  let recipeUrl = new URL(recipePath(first), indexUrl);
  const stage = $('stage');
  const view = await ShardView.create({
    container: stage,
    backend: requestedBackend(),
    media: { resolve: (asset) => new URL(asset.path ?? '', recipeUrl).href },
  });
  document.documentElement.dataset.backend = view.backend;
  view.on('itemError', ({ id, error }) => console.warn(`item ${id} could not be shown:`, error));
  view.on('busy', (state) => {
    status.textContent = state ? `${state.label}${state.total ? ` ${Math.round((Math.min(state.done, state.total) / state.total) * 100)}%` : '…'}` : '';
  });

  const caption = $('caption');
  // The caption fades once the shard has been turned a little (frames are
  // also drawn while it moves by itself, so count camera travel, not frames).
  let stopFade: (() => void) | null = null;
  const showCaption = (recipe: Recipe) => {
    document.title = recipe.title ? `${recipe.title} · Shards` : 'Shards';
    $('title').textContent = recipe.title;
    $('description').textContent = recipe.description ?? '';
    caption.hidden = !recipe.title;
    caption.classList.remove('faded');
    stopFade?.();
    let start: { azimuth: number; elevation: number } | null = null;
    const off = view.on('frame', ({ pose }) => {
      start ??= { azimuth: pose.azimuth, elevation: pose.elevation };
      if (Math.abs(pose.azimuth - start.azimuth) + Math.abs(pose.elevation - start.elevation) > 0.6) {
        caption.classList.add('faded');
        off();
      }
    });
    stopFade = off;
  };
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

  // ── the network ─────────────────────────────────────────────────────────

  let current = first.id;
  const many = index.shards.length > 1;
  const overlay = $('network');
  const mapButton = $<HTMLButtonElement>('map');
  const minimap = $<HTMLButtonElement>('minimap');
  let network: NetworkMap | null = null;
  let mini: NetworkMap | null = null;
  const openNetwork = (open: boolean) => {
    if (!network || open === !overlay.hidden) return;
    overlay.hidden = !open;
    mapButton.setAttribute('aria-pressed', String(open));
    network.show(open);
    if (open) {
      network.setCurrent(current);
      network.fit();
      network.focusCurrent();
    } else {
      mapButton.focus({ preventScroll: true });
    }
  };
  if (many) {
    network = new NetworkMap({
      container: overlay,
      onOpen: (id) => {
        openNetwork(false);
        const entry = find(id);
        if (entry && entry.id !== current) void travel(entry, true);
      },
    });
    network.set(index, current);
    mini = new NetworkMap({ container: minimap, mini: true });
    mini.set(index, current);
    mapButton.hidden = false;
    minimap.hidden = false;
    mapButton.onclick = () => openNetwork(overlay.hidden);
    minimap.onclick = () => openNetwork(true);
    $('network-close').onclick = () => openNetwork(false);
  }

  let travelling = 0;
  /** Show another shard in place: fade out, swap the recipe, fade in. */
  const travel = async (entry: IndexEntry, push: boolean) => {
    const ticket = ++travelling;
    const url = new URL(recipePath(entry), indexUrl);
    const [recipe] = await Promise.all([fetchJson(url).then(parseRecipe), (stage.classList.add('leaving'), sleep(450))]);
    if (ticket !== travelling) return;
    current = entry.id;
    if (push) {
      const next = new URLSearchParams(location.search);
      next.set('shard', entry.id);
      history.pushState({ shard: entry.id }, '', `?${next}`);
    }
    network?.setCurrent(current);
    mini?.setCurrent(current);
    recipeUrl = url;
    view.unfocus();
    showCaption(recipe);
    sound.hidden = !hasSound(recipe);
    await view.setRecipe(recipe);
    if (ticket === travelling) stage.classList.remove('leaving');
  };
  window.addEventListener('popstate', () => {
    const entry = find(new URLSearchParams(location.search).get('shard')) ?? find(index.default ?? null) ?? index.shards[0];
    if (entry && entry.id !== current) void travel(entry, false);
  });

  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Escape') {
      if (!overlay.hidden) openNetwork(false);
      else view.unfocus();
      return;
    }
    if (!overlay.hidden && e.key !== 'n' && e.key !== 'N') return;
    if (e.key === 'm' || e.key === 'M') toggleMode();
    if (e.key === 's' || e.key === 'S') void toggleSound();
    if ((e.key === 'n' || e.key === 'N') && many) openNetwork(overlay.hidden);
  });

  const recipe = parseRecipe(await fetchJson(recipeUrl));
  showCaption(recipe);
  sound.hidden = !hasSound(recipe);
  $('controls').hidden = false;

  await view.setRecipe(recipe);
  showMode();
  // For tests and the editor's preview: the view, once ready.
  (window as unknown as { shard?: ShardView }).shard = view;
  // `?debug` exposes three.js and TSL for poking at materials from the console.
  if (params.has('debug')) Object.assign(window, { TSL, THREE });
  document.documentElement.dataset.ready = 'true';
}

function hasSound(recipe: Recipe): boolean {
  return recipe.items.some((i) => ['audio', 'video'].includes(recipe.assets[i.asset]?.kind ?? ''));
}

main().catch((error) => {
  console.error(error);
  status.textContent = error instanceof Error ? error.message : String(error);
  document.documentElement.dataset.ready = 'error';
});
