/**
 * The editor: one window, one open project, one open shard.
 *
 *  ┌ ☰ project ─────────────── undo redo ── Preview Commit Push ┐
 *  │ shards  │                                       │ inspector │
 *  │─────────│              viewport                 │           │
 *  │ library │                                       │           │
 *  ├─────────┴───────────────────────────────────────┴───────────┤
 *  │ console (slides up)                                          │
 *  └ status bar ──────────────────────────────────────────────────┘
 *
 * Every border is draggable. The projects list is an overlay on the left.
 */
import { type BusyState, type Recipe, type RenderMode, ShardView, removeItem, updateItem } from '@shards/core';
import { applyOperations, assistRequest, parseAssistReply } from '@shards/intake';
import type { Backend, LogEvent, Project, RepoStatus, Settings } from './backend/types';
import { Session } from './session';
import { Console } from './ui/console';
import { commitDialog, deleteProjectDialog, notice, publishDialog } from './ui/dialogs';
import { $, clear, h, message } from './ui/dom';
import { renderInspector } from './ui/inspector';
import { splitter } from './ui/layout';
import { renderProjects } from './ui/projects';
import { openSettings } from './ui/settings';
import { icon } from './ui/icons';
import { renderLayers } from './ui/layers';
import { openViewer } from './ui/viewer';
import { ExportPanel } from './ui/export';
import { NetworkOverlay } from './ui/network';
import { renderLibrary, renderShards, updateLibraryProgress } from './ui/sidebar';

const LAST_PROJECT = 'shards.lastProject';
const RENDER_MODE = 'shards.renderMode';
const SOUND = 'shards.sound';
const AUTO_ROTATE = 'shards.autoRotate';
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const lastShardKey = (projectId: string) => `shards.lastShard.${projectId}`;

export class App {
  private settings!: Settings;
  private projects: Project[] = [];
  private session: Session | null = null;
  private shardId: string | null = null;
  private selected: string | null = null;
  private view: ShardView | null = null;
  private viewReady: Promise<ShardView> | null = null;
  private exporter!: ExportPanel;
  private network!: NetworkOverlay;
  private console!: Console;
  private status: RepoStatus | null = null;
  private statusTimer = 0;
  private liveFrame = 0;
  private pendingLive: Recipe | null = null;
  private previewOpen = false;
  private previewObserver: ResizeObserver | null = null;
  private detachSession: (() => void) | null = null;
  private lastReply: { shard: string; text: string; error: boolean } | null = null;
  /** Items hidden in the editor only, by shard; forgotten when the project closes. */
  private tempHidden = new Map<string, Set<string>>();
  private focused: string | null = null;
  private renderMode: RenderMode = localStorage.getItem(RENDER_MODE) === 'flat' ? 'flat' : 'full';
  private soundOn = localStorage.getItem(SOUND) === 'on';
  /** Whether the viewport turns on its own when left alone (the recipe sets how fast). */
  private autoRotateOn = localStorage.getItem(AUTO_ROTATE) !== 'off';
  /** Work the app itself is doing (the view reports its own). */
  private appBusy: BusyState | null = null;
  private viewBusy: BusyState | null = null;
  private busyTimer = 0;

  constructor(private readonly backend: Backend) {}

  async start(): Promise<void> {
    this.settings = await this.backend.getSettings();
    this.applyAppearance();
    this.console = new Console($('#console'), $('#console-badge'), () => document.body.classList.contains('console-open'));
    this.backend.onLog((e) => this.onLog(e));
    this.layout();
    this.bindTopbar();
    this.bindViewportTools();
    this.exporter = new ExportPanel({
      root: $('#viewport'),
      toolbar: $('#viewport-left'),
      view: () => this.view,
      backend: this.backend,
      title: () => this.recipe()?.title,
      renderMode: () => this.renderMode,
      flash: (text) => this.flash(text),
      opening: () => this.network.toggle(false),
    });
    this.network = new NetworkOverlay({
      root: $('#viewport'),
      toolbar: $('#viewport-left'),
      index: () => this.session?.index ?? null,
      current: () => this.shardId,
      open: (id) => void this.openShard(id),
      move: (places) => void this.session?.placeShards(places).catch((e: unknown) => this.log('error', `The shards could not be moved: ${message(e)}`)),
      opening: () => this.exporter.toggle(false),
    });
    this.bindKeys();
    this.backend.onDropPaths((paths, at) => void this.dropPaths(paths, at));
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.applyAppearance());
    document.documentElement.dataset.backend = this.backend.kind;

    this.projects = await this.backend.projects();
    const last = localStorage.getItem(LAST_PROJECT);
    const first = this.projects.find((p) => p.id === last) ?? this.projects[0];
    if (first) await this.openProject(first.id);
    else this.toggleProjects(true);
    this.render();
  }

  // ── logging ──────────────────────────────────────────────────────────────

  private onLog(e: LogEvent): void {
    // An import's progress belongs under its row in the library.
    const task = e.progress?.task;
    if (task?.startsWith('import:') && e.progress && !e.progress.done) this.session?.importProgress(task.slice(7), e.progress.step, e.progress.current, e.progress.total);
    this.console.add(e);
    if (!e.progress && (e.level === 'error' || e.level === 'warn')) this.flash(e.message, e.level);
  }

  log = (level: 'info' | 'warn' | 'error', text: string) => {
    this.onLog({ level, source: 'editor', message: text, projectId: this.session?.project.id ?? null, progress: null });
  };

  private flash(text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    const line = $('#statusline');
    clear(line, h('span', {}, text));
    line.className = level;
  }

  // ── appearance and layout ────────────────────────────────────────────────

  private applyAppearance(): void {
    const { theme, fontSize } = this.settings.appearance;
    const dark = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.documentElement.style.fontSize = `${fontSize}px`;
  }

  private layout(): void {
    const ws = $('#workspace');
    const app = $('#app');
    const after = () => {
      this.view?.resize();
      if (this.previewOpen) void this.previewBounds();
    };
    splitter({ el: $('#split-left'), variable: '--left-w', target: ws, axis: 'x', sign: 1, min: 180, max: () => window.innerWidth * 0.45, initial: 260, onChange: after });
    splitter({ el: $('#split-right'), variable: '--right-w', target: ws, axis: 'x', sign: -1, min: 220, max: () => window.innerWidth * 0.5, initial: 320, onChange: after });
    splitter({ el: $('#split-shards'), variable: '--shards-h', target: $('#left'), axis: 'y', sign: 1, min: 80, max: () => $('#left').clientHeight - 120, initial: 200 });
    splitter({ el: $('#split-console'), variable: '--console-h', target: app, axis: 'y', sign: -1, min: 90, max: () => window.innerHeight * 0.7, initial: 220, onChange: after });
    splitter({ el: $('#split-layers'), variable: '--layers-h', target: $('#right'), axis: 'y', sign: -1, min: 76, max: () => $('#right').clientHeight - 140, initial: 220 });
    $('#console-toggle').onclick = () => this.toggleConsole();
    $('#scrim').onclick = () => this.toggleProjects(false);
  }

  private toggleConsole(open = !document.body.classList.contains('console-open')): void {
    document.body.classList.toggle('console-open', open);
    $('#console-toggle').setAttribute('aria-expanded', String(open));
    if (open) this.console.opened();
    // The viewport changes size when the transition ends.
    setTimeout(() => {
      this.view?.resize();
      if (this.previewOpen) void this.previewBounds();
    }, 220);
  }

  private toggleProjects(open = !document.body.classList.contains('projects-open')): void {
    if (open) void this.closePreview();
    document.body.classList.toggle('projects-open', open);
    $('#projects-toggle').setAttribute('aria-expanded', String(open));
    if (open) this.renderProjects();
  }

  // ── projects ─────────────────────────────────────────────────────────────

  private async refreshProjects(): Promise<void> {
    this.projects = await this.backend.projects();
    this.renderProjects();
  }

  private renderProjects(): void {
    renderProjects($('#projects'), {
      projects: this.projects,
      current: this.session?.project.id ?? null,
      canOpenFolders: this.backend.kind === 'tauri',
      open: (id) => {
        this.toggleProjects(false);
        void this.openProject(id);
      },
      create: async (name) => {
        const p = await this.guard(this.backend.createProject(name));
        if (!p) return;
        await this.refreshProjects();
        this.toggleProjects(false);
        await this.openProject(p.id);
      },
      openFolder: async () => {
        const path = await this.backend.pickFolder();
        if (!path) return;
        const p = await this.guard(this.backend.openFolder(path));
        if (!p) return;
        await this.refreshProjects();
        this.toggleProjects(false);
        await this.openProject(p.id);
      },
      clone: async (url) => {
        this.flash(`Cloning ${url}…`);
        const p = await this.guard(this.backend.cloneProject(url));
        if (!p) return;
        await this.refreshProjects();
        this.toggleProjects(false);
        await this.openProject(p.id);
      },
      rename: async (id, name) => {
        const p = await this.guard(this.backend.renameProject(id, name));
        if (p && this.session?.project.id === id) this.session.project = p;
        await this.refreshProjects();
        this.renderTopbar();
      },
      remove: async (p) => {
        const choice = await deleteProjectDialog(p);
        if (!choice) return;
        await this.guard(this.backend.deleteProject(p.id, choice.deleteFiles));
        if (this.session?.project.id === p.id) this.closeProject();
        await this.refreshProjects();
      },
      settings: () => {
        this.toggleProjects(false);
        void this.openSettings();
      },
      close: () => this.toggleProjects(false),
    });
  }

  private closeProject(): void {
    this.exporter.stop();
    this.network.toggle(false);
    this.detachSession?.();
    this.tempHidden.clear();
    this.session = null;
    this.shardId = null;
    this.selected = null;
    this.status = null;
    this.render();
  }

  async openProject(id: string): Promise<void> {
    const project = this.projects.find((p) => p.id === id);
    if (!project) return;
    await this.closePreview();
    await this.session?.flush();
    this.detachSession?.();
    try {
      // Bring the site runtime up to date with this editor's build.
      if (this.backend.kind === 'tauri') await this.backend.syncRuntime(id).catch(() => false);
      this.session = await Session.open(this.backend, project, this.log);
    } catch (e) {
      this.log('error', `${project.name} could not be opened: ${message(e)}`);
      return;
    }
    localStorage.setItem(LAST_PROJECT, id);
    this.tempHidden.clear();
    const s = this.session;
    let progressFrame = 0;
    const offChange = s.on(() => this.onSessionChange());
    // Progress ticks often: it updates the library's bars in place, once a frame at most.
    const offProgress = s.onProgress(() => {
      progressFrame ||= requestAnimationFrame(() => {
        progressFrame = 0;
        updateLibraryProgress($('#library'), s);
      });
    });
    this.detachSession = () => {
      offChange();
      offProgress();
      cancelAnimationFrame(progressFrame);
    };
    const last = localStorage.getItem(lastShardKey(id));
    const shard = s.index.shards.find((e) => e.id === last)?.id ?? s.index.default ?? s.index.shards[0]?.id ?? null;
    this.shardId = null;
    this.selected = null;
    if (shard) await this.openShard(shard);
    this.render();
    this.refreshStatus();
  }

  private onSessionChange(): void {
    this.network.refresh();
    this.renderSidebar();
    this.renderInspector();
    this.renderLayers();
    this.renderTopbar();
    this.scheduleStatus();
  }

  // ── shards ───────────────────────────────────────────────────────────────

  private recipe(): Recipe | null {
    return this.shardId ? this.session?.recipes.get(this.shardId) ?? null : null;
  }

  async openShard(id: string): Promise<void> {
    if (!this.session) return;
    // A recording is of one shard: switching ends it, thrown away.
    if (id !== this.shardId) this.exporter.cancelRecording();
    this.shardId = id;
    this.selected = null;
    localStorage.setItem(lastShardKey(this.session.project.id), id);
    this.render();
    const recipe = this.recipe();
    if (recipe) await this.show(recipe);
  }

  private async ensureView(): Promise<ShardView> {
    if (this.view) return this.view;
    this.viewReady ??= (async () => {
      const container = $('#viewport-canvas');
      this.setAppBusy({ label: 'Starting the renderer', done: 0, total: 0 });
      const view = await ShardView.create({
        container,
        media: {
          resolve: (asset) => {
            if (!asset.path || !this.session || !this.shardId) return '';
            return this.session.url(this.session.projectPathOf(this.shardId, asset.path));
          },
        },
      });
      this.setAppBusy(null);
      view.on('pick', ({ id }) => this.select(id));
      view.on('focus', ({ id }) => {
        this.focused = id;
        $('#focus-back').hidden = !id;
        this.renderLayers();
      });
      view.on('busy', (state) => {
        this.viewBusy = state;
        this.showBusy();
      });
      view.on('itemError', ({ id, error }) => this.log('warn', `Item ${id} could not be shown: ${message(error)}`));
      view.audio.setMuted(!this.soundOn);
      view.setAutoRotate(this.autoRotateOn);
      if (this.renderMode !== 'full') await view.setRenderMode(this.renderMode);
      document.documentElement.dataset.renderer = view.backend;
      // For tests and poking at from the developer tools.
      (window as unknown as { shardView?: ShardView }).shardView = view;
      $('#renderer').textContent = view.backend === 'webgpu' ? 'WebGPU' : 'WebGL 2';
      this.view = view;
      return view;
    })();
    return this.viewReady;
  }

  private async show(recipe: Recipe): Promise<void> {
    try {
      const view = await this.ensureView();
      view.setTemporarilyHidden(this.hiddenFor(this.shardId));
      await view.setRecipe(recipe);
      view.setSelected(this.selected);
    } catch (e) {
      this.log('error', `The shard could not be drawn: ${message(e)}`);
    }
  }

  /** Show a change now without recording it (slider drags). */
  private live(recipe: Recipe): void {
    this.pendingLive = recipe;
    if (this.liveFrame) return;
    this.liveFrame = requestAnimationFrame(() => {
      this.liveFrame = 0;
      const r = this.pendingLive;
      this.pendingLive = null;
      if (r) void this.view?.setRecipe(r).catch((e) => this.log('warn', message(e)));
    });
  }

  /** Record a change: undo step, save, redraw. */
  private commit(recipe: Recipe): void {
    if (!this.session || !this.shardId) return;
    try {
      const saved = this.session.update(this.shardId, recipe);
      void this.show(saved);
    } catch (e) {
      this.log('error', `That change is not valid: ${message(e)}`);
      const current = this.recipe();
      if (current) void this.show(current);
    }
  }

  private select(id: string | null): void {
    if (id === this.selected) return;
    this.selected = id;
    this.view?.setSelected(id);
    this.renderInspector();
    this.renderLayers();
  }

  private hiddenFor(shardId: string | null): Set<string> {
    if (!shardId) return new Set();
    let set = this.tempHidden.get(shardId);
    if (!set) this.tempHidden.set(shardId, (set = new Set()));
    return set;
  }

  private toggleHidden(id: string): void {
    const set = this.hiddenFor(this.shardId);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    this.view?.setTemporarilyHidden(set);
    this.renderLayers();
  }

  private rename(id: string, label: string): void {
    const r = this.recipe();
    if (!r) return;
    this.commit({ ...r, items: r.items.map((i) => (i.id === id ? { ...i, label: label || undefined } : i)) });
  }

  // ── viewport tools and progress ──────────────────────────────────────────

  private bindViewportTools(): void {
    const mode = $('#render-mode');
    const showMode = () => {
      for (const b of mode.querySelectorAll<HTMLButtonElement>('button')) {
        const on = b.dataset.mode === this.renderMode;
        b.classList.toggle('on', on);
        b.setAttribute('aria-checked', String(on));
      }
    };
    showMode();
    for (const b of mode.querySelectorAll<HTMLButtonElement>('button')) b.onclick = () => void this.setRenderMode(b.dataset.mode as RenderMode);
    const sound = $('#sound-btn');
    const showSound = () => {
      sound.replaceChildren(icon(this.soundOn ? 'sound' : 'soundOff'));
      sound.title = this.soundOn ? 'Sound on' : 'Sound off';
      sound.setAttribute('aria-pressed', String(this.soundOn));
    };
    showSound();
    sound.onclick = async () => {
      this.soundOn = !this.soundOn;
      localStorage.setItem(SOUND, this.soundOn ? 'on' : 'off');
      showSound();
      const view = this.view;
      if (!view) return;
      await view.audio.enable();
      view.audio.setMuted(!this.soundOn);
    };
    const rotate = $('#rotate-btn');
    const showRotate = () => {
      rotate.classList.toggle('on', this.autoRotateOn);
      rotate.title = this.autoRotateOn ? 'Turns on its own when left alone: on' : 'Turns on its own when left alone: off';
      rotate.setAttribute('aria-pressed', String(this.autoRotateOn));
    };
    showRotate();
    rotate.onclick = () => {
      this.autoRotateOn = !this.autoRotateOn;
      localStorage.setItem(AUTO_ROTATE, this.autoRotateOn ? 'on' : 'off');
      showRotate();
      this.view?.setAutoRotate(this.autoRotateOn);
    };
    $('#focus-back').onclick = () => this.view?.unfocus();
    // Any press in the viewport may start audio (browsers need a gesture).
    $('#viewport').addEventListener('pointerdown', () => {
      if (this.soundOn) void this.view?.audio.enable();
    });
  }

  private async setRenderMode(mode: RenderMode): Promise<void> {
    if (mode === this.renderMode) return;
    this.renderMode = mode;
    localStorage.setItem(RENDER_MODE, mode);
    for (const b of $('#render-mode').querySelectorAll<HTMLButtonElement>('button')) {
      const on = b.dataset.mode === mode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    }
    try {
      await this.view?.setRenderMode(mode);
    } catch (e) {
      this.log('error', `The view could not be switched: ${message(e)}`);
    }
  }

  private setAppBusy(state: BusyState | null): void {
    this.appBusy = state;
    this.showBusy();
  }

  /**
   * The progress card over the viewport. Work the app starts shows at once;
   * the view's own work shows after a moment, so quick edits do not flicker.
   */
  private showBusy(): void {
    const state = this.viewBusy ?? this.appBusy;
    const el = $('#viewport-busy');
    clearTimeout(this.busyTimer);
    if (!state) {
      el.hidden = true;
      return;
    }
    const paint = () => {
      el.hidden = false;
      $('.busy-label', el).textContent = `${state.label}…`;
      const known = state.total > 0;
      el.classList.toggle('indeterminate', !known);
      el.style.setProperty('--progress', known ? `${Math.round((Math.min(state.done, state.total) / state.total) * 100)}%` : '0%');
    };
    if (!el.hidden || this.appBusy) paint();
    else this.busyTimer = window.setTimeout(paint, 180);
  }

  private async createShard(): Promise<void> {
    if (!this.session) return;
    const n = this.session.index.shards.length + 1;
    const id = await this.guard(this.session.createShard(`Shard ${n}`));
    if (id) await this.openShard(id);
  }

  private async deleteShard(id: string): Promise<void> {
    if (!this.session) return;
    const entry = this.session.index.shards.find((s) => s.id === id);
    if (!(await this.backend.confirm(`Delete the shard “${entry?.title ?? id}”? Its recipe is removed; library files stay.`, 'Delete shard'))) return;
    await this.guard(this.session.deleteShard(id));
    if (this.shardId === id) {
      const next = this.session.index.shards[0]?.id;
      this.shardId = null;
      if (next) await this.openShard(next);
      else this.render();
    }
  }

  private async addToShard(shardId: string, hashes: string[]): Promise<void> {
    const s = this.session;
    if (!s) return;
    const names = s.library.filter((f) => hashes.includes(f.hash)).map((f) => f.name);
    // Say what is happening before the work starts, and let it reach the screen.
    this.setAppBusy({ label: `Adding ${names.length === 1 ? names[0] : `${names.length} files`}`, done: 0, total: 0 });
    await nextFrame();
    await nextFrame();
    try {
      const recipe = s.addToShard(shardId, hashes);
      const added = recipe.items[recipe.items.length - 1];
      if (shardId !== this.shardId) {
        await this.openShard(shardId);
        if (added) this.select(added.id);
      } else {
        if (added) this.select(added.id);
        await this.show(recipe);
      }
    } catch (e) {
      this.log('error', message(e));
    } finally {
      this.setAppBusy(null);
    }
  }

  private undo(direction: 'undo' | 'redo'): void {
    if (!this.session || !this.shardId) return;
    const r = this.session.undoStep(this.shardId, direction);
    if (r) {
      if (this.selected && !r.items.some((i) => i.id === this.selected)) this.selected = null;
      void this.show(r);
    }
  }

  // ── library ──────────────────────────────────────────────────────────────

  private async dropPaths(paths: string[], at: { x: number; y: number }): Promise<void> {
    if (!this.session) {
      this.log('warn', 'Open a project before adding files.');
      return;
    }
    // Dropped straight onto a shard: each file goes into it too, as it arrives.
    const over = (document.elementFromPoint(at.x, at.y) as HTMLElement | null)?.closest<HTMLElement>('[data-drop-shard]');
    const shard = over?.dataset.dropShard === 'current' ? this.shardId : over?.dataset.dropShard;
    let adding = Promise.resolve();
    const onEntry = shard ? (e: { hash: string }) => (adding = adding.then(() => this.addToShard(shard, [e.hash]))) : undefined;
    await this.guard(this.session.importPaths(paths, onEntry));
    await adding;
  }

  private async pickFiles(): Promise<void> {
    if (!this.session) return;
    if (this.backend.kind === 'mock') {
      const input = h('input', { type: 'file', multiple: true });
      input.onchange = () => void this.session?.importFiles([...(input.files ?? [])]);
      input.click();
      return;
    }
    const paths = await this.backend.pickFiles();
    if (paths?.length) await this.guard(this.session.importPaths(paths));
  }

  /** Remove a file from the library and from every shard that shows it, after asking. */
  private async removeFile(hash: string): Promise<void> {
    const s = this.session;
    const file = s?.library.find((f) => f.hash === hash);
    if (!s || !file) return;
    const uses = s.shardsUsing(hash);
    const names = uses.map((u) => `“${u.title}”${u.count > 1 ? ` (${u.count} items)` : ''}`);
    const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
    const text = uses.length
      ? `Remove “${file.name}” from the library? It is in ${list}, and will be taken out of ${uses.length === 1 ? 'that shard' : 'those shards'} too. This cannot be undone, though committed versions keep it.`
      : `Remove “${file.name}” from the library?`;
    if (!(await this.backend.confirm(text, 'Remove from library'))) return;
    const changed = await this.guard(s.removeFromLibrary(hash));
    if (!changed) return;
    if (uses.length) this.log('info', `Removed ${file.name} from ${uses.length} shard${uses.length === 1 ? '' : 's'} and the library`);
    if (this.shardId && changed.includes(this.shardId)) {
      const r = this.recipe();
      if (r) {
        if (this.selected && !r.items.some((i) => i.id === this.selected)) this.selected = null;
        if (this.focused && !r.items.some((i) => i.id === this.focused)) this.view?.unfocus();
        this.renderInspector();
        this.renderLayers();
        void this.show(r);
      }
    }
  }

  private async analyze(hash: string): Promise<void> {
    if (!this.session) return;
    const f = this.session.library.find((x) => x.hash === hash);
    const key = `analyse-${hash}`;
    this.console.process(key, `Analysing ${f?.name ?? hash.slice(0, 8)}`);
    try {
      await this.session.analyze([hash], { force: true });
    } finally {
      this.console.process(key, null);
    }
  }

  // ── AI requests ──────────────────────────────────────────────────────────

  private async ask(text: string): Promise<string> {
    const s = this.session;
    const recipe = this.recipe();
    const shard = this.shardId;
    if (!s || !recipe || !shard) throw new Error('Open a shard first.');
    try {
      const request = assistRequest(recipe, text, { selection: this.selected ? [this.selected] : [], analyses: s.analysesFor(recipe) });
      const res = await this.backend.aiStructured(s.project.id, request);
      const reply = parseAssistReply(res.json);
      const result = applyOperations(recipe, reply.operations);
      for (const r of result.rejected) this.log('warn', `AI change not made (${r.op.target} ${r.op.path}): ${r.reason}`);
      const cost = res.costUsd ? `, $${res.costUsd.toFixed(4)}` : '';
      const skipped = result.rejected.length ? ` ${result.rejected.length} change(s) could not be made; see the console.` : '';
      const out = `${reply.reply || (result.applied.length ? 'Done.' : 'No change.')}${skipped} (${res.model}${cost})`;
      this.lastReply = { shard, text: out, error: false };
      if (result.applied.length) this.commit(result.recipe);
      else this.renderInspector();
      return out;
    } catch (e) {
      this.lastReply = { shard, text: message(e), error: true };
      this.renderInspector();
      throw e;
    }
  }

  // ── git ──────────────────────────────────────────────────────────────────

  private scheduleStatus(): void {
    clearTimeout(this.statusTimer);
    this.statusTimer = window.setTimeout(() => this.refreshStatus(), 1200);
  }

  private refreshStatus(): void {
    const s = this.session;
    if (!s) return;
    void this.backend
      .gitStatus(s.project.id)
      .then((st) => {
        this.status = st;
        this.renderTopbar();
      })
      .catch(() => {
        this.status = null;
        this.renderTopbar();
      });
  }

  private async commitFlow(): Promise<boolean> {
    const s = this.session;
    if (!s) return false;
    await s.flush();
    const status = await this.guard(this.backend.gitStatus(s.project.id));
    if (!status) return false;
    if (!status.changes.length) {
      this.flash('Nothing to commit.');
      return true;
    }
    await this.closePreview();
    const title = this.recipe()?.title;
    const msg = await commitDialog(status, title ? `Edit ${title}` : 'Edit shards');
    if (!msg) return false;
    const next = await this.guard(this.backend.gitCommit(s.project.id, msg));
    if (!next) return false;
    this.status = next;
    this.renderTopbar();
    this.flash(`Committed: ${msg.split('\n')[0]}`);
    return true;
  }

  private async pushFlow(): Promise<void> {
    const s = this.session;
    if (!s) return;
    await s.flush();
    let status = await this.guard(this.backend.gitStatus(s.project.id));
    if (!status) return;
    if (status.changes.length) {
      if (!(await this.backend.confirm('There are uncommitted changes. Commit them first?', 'Push'))) return;
      if (!(await this.commitFlow())) return;
    }
    status = (await this.guard(this.backend.gitStatus(s.project.id))) ?? status;
    if (!status.remote) {
      await this.closePreview();
      const secrets = await this.backend.secretStatus();
      const choice = await publishDialog(s.project, secrets.github);
      if (!choice) return;
      if (choice.kind === 'create') {
        this.flash('Creating the repository and publishing…');
        const published = await this.guard(this.backend.githubPublish(s.project.id, choice.name, choice.isPrivate));
        if (!published) return;
        this.refreshStatus();
        if (published.siteUrl) {
          notice('Published', `The site will be at ${published.siteUrl} once GitHub has built it (usually a minute or two).`, {
            label: 'Open',
            open: () => void this.backend.openExternal(published.siteUrl!),
          });
        } else {
          notice('Pushed', `The repository is at ${published.repository}, but GitHub Pages could not be turned on: ${published.pagesError}. Turn it on in the repository's settings (Pages → deploy from main, root).`);
        }
        return;
      }
      if (!(await this.guard(this.backend.gitSetRemote(s.project.id, choice.url)))) return;
    }
    this.flash(`Pushing ${status.branch}…`);
    try {
      this.status = await this.backend.gitPush(s.project.id);
      this.renderTopbar();
      this.flash(`Pushed ${this.status.branch}.`);
    } catch (e) {
      const text = message(e);
      if (/pull first/i.test(text) && (await this.backend.confirm(`${text}\n\nPull now?`, 'Push'))) {
        const outcome = await this.guard(this.backend.gitPull(s.project.id));
        if (!outcome) return;
        await s.reload();
        const r = this.recipe();
        if (r) await this.show(r);
        await this.pushFlow();
      } else {
        this.log('error', text);
      }
    }
  }

  // ── preview ──────────────────────────────────────────────────────────────

  private async openPreview(): Promise<void> {
    const s = this.session;
    if (!s) return;
    await s.flush();
    if (this.backend.kind === 'tauri') await this.backend.syncRuntime(s.project.id).catch(() => false);
    const info = await this.guard(this.backend.previewUrl(s.project.id));
    if (!info) return;
    const { projectUrl } = info;
    const url = this.shardId ? `${projectUrl}?shard=${encodeURIComponent(this.shardId)}` : projectUrl;
    this.previewOpen = true;
    document.body.classList.add('previewing');
    $('#preview-url').textContent = url;
    const host = $('#preview-host');
    if (this.backend.kind === 'tauri') {
      clear(host);
      await this.guard(this.backend.previewShow(url, host.getBoundingClientRect()));
      this.previewObserver = new ResizeObserver(() => void this.previewBounds());
      this.previewObserver.observe(host);
    } else {
      clear(host, h('iframe', { src: url, title: 'Preview', allow: 'autoplay' }));
    }
    $('#preview-open').onclick = () => void this.backend.openExternal(url);
    $('#preview-reload').onclick = () => {
      if (this.backend.kind === 'tauri') void this.backend.previewReload();
      else host.querySelector('iframe')?.contentWindow?.location.reload();
    };
    $('#preview-close').onclick = () => void this.closePreview();
  }

  private async previewBounds(): Promise<void> {
    if (!this.previewOpen || this.backend.kind !== 'tauri') return;
    await this.backend.previewBounds($('#preview-host').getBoundingClientRect()).catch(() => {});
  }

  private async closePreview(): Promise<void> {
    if (!this.previewOpen) return;
    this.previewOpen = false;
    this.previewObserver?.disconnect();
    this.previewObserver = null;
    document.body.classList.remove('previewing');
    clear($('#preview-host'));
    if (this.backend.kind === 'tauri') await this.backend.previewHide().catch(() => {});
    this.view?.resize();
  }

  // ── settings ─────────────────────────────────────────────────────────────

  private async openSettings(): Promise<void> {
    await this.closePreview();
    await openSettings({
      backend: this.backend,
      settings: this.settings,
      apply: (s) => {
        this.settings = s;
        this.applyAppearance();
      },
      log: this.log,
    });
  }

  // ── chrome ───────────────────────────────────────────────────────────────

  private bindTopbar(): void {
    $('#projects-toggle').onclick = () => this.toggleProjects();
    $('#project-name').onclick = () => this.toggleProjects();
    $('#undo').onclick = () => this.undo('undo');
    $('#redo').onclick = () => this.undo('redo');
    $('#preview-btn').onclick = () => void (this.previewOpen ? this.closePreview() : this.openPreview());
    $('#commit-btn').onclick = () => void this.commitFlow();
    $('#push-btn').onclick = () => void this.pushFlow();
    $('#settings-btn').onclick = () => void this.openSettings();
  }

  private bindKeys(): void {
    window.addEventListener('keydown', (e) => {
      const mod = e.metaKey || e.ctrlKey;
      const typing = (e.target as HTMLElement).closest('input, textarea, select, [contenteditable]');
      if (mod && e.key.toLowerCase() === 'z' && !typing) {
        e.preventDefault();
        this.undo(e.shiftKey ? 'redo' : 'undo');
      } else if (mod && e.key.toLowerCase() === 'y' && !typing) {
        e.preventDefault();
        this.undo('redo');
      } else if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void this.session?.flush().then(() => this.flash('Saved.'));
      } else if (e.key === '`' && mod) {
        e.preventDefault();
        this.toggleConsole();
      } else if (!typing && e.key === 'Escape') {
        if (document.body.classList.contains('projects-open')) this.toggleProjects(false);
        else if (this.view?.focused) this.view.unfocus();
        else this.select(null);
      } else if (!typing && (e.key === 'Delete' || e.key === 'Backspace') && this.selected) {
        e.preventDefault();
        this.removeSelected();
      } else if (!typing && !mod && (e.key === '[' || e.key === ']') && this.selected) {
        e.preventDefault();
        this.resizeSelected(e.key === ']' ? 1.12 : 1 / 1.12);
      }
    });
  }

  /** Make the selected item larger or smaller ([ and ]). */
  private resizeSelected(factor: number): void {
    const r = this.recipe();
    const item = r?.items.find((i) => i.id === this.selected);
    if (!r || !item) return;
    const scale = Math.min(20, Math.max(0.1, Math.round(item.placement.scale * factor * 1000) / 1000));
    this.commit(updateItem(r, item.id, (i) => ({ ...i, placement: { ...i.placement, scale } })));
    this.renderInspector();
  }

  private removeSelected(): void {
    const r = this.recipe();
    if (!r || !this.selected) return;
    const id = this.selected;
    this.selected = null;
    this.commit(removeItem(r, id));
  }

  private async guard<T>(p: Promise<T>): Promise<T | null> {
    try {
      return await p;
    } catch (e) {
      this.log('error', message(e));
      return null;
    }
  }

  // ── rendering ────────────────────────────────────────────────────────────

  render(): void {
    this.renderTopbar();
    this.renderSidebar();
    this.renderInspector();
    this.renderLayers();
    const hasProject = !!this.session;
    const hasShard = !!this.recipe();
    document.body.classList.toggle('no-project', !hasProject);
    document.body.classList.toggle('no-shard', hasProject && !hasShard);
    const empty = $('#empty');
    clear(
      empty,
      !hasProject
        ? h('div', { class: 'empty-state' }, icon('shard'), h('h2', {}, 'No project open'), h('p', {}, 'Open the projects list at the top left, then name a new project or open one.'))
        : !hasShard
          ? h('div', { class: 'empty-state' }, icon('shard'), h('h2', {}, 'No shard yet'), h('p', {}, 'Make one with + under Shards, then drag files from the library onto it.'))
          : null,
    );
  }

  private renderTopbar(): void {
    const s = this.session;
    $('#project-name').textContent = s ? s.project.name : 'Shards';
    const canUndo = !!(s && this.shardId && s.canUndo(this.shardId));
    const canRedo = !!(s && this.shardId && s.canRedo(this.shardId));
    ($('#undo') as HTMLButtonElement).disabled = !canUndo;
    ($('#redo') as HTMLButtonElement).disabled = !canRedo;
    for (const id of ['#preview-btn', '#commit-btn', '#push-btn']) ($(id) as HTMLButtonElement).disabled = !s;
    $('#preview-btn .label').textContent = this.previewOpen ? 'Close preview' : 'Preview';
    $('#preview-btn').classList.toggle('on', this.previewOpen);
    const st = this.status;
    $('#commit-btn .count').textContent = st?.changes.length ? String(st.changes.length) : '';
    $('#push-btn .label').textContent = st && !st.remote ? 'Publish' : `Push ${st?.branch ?? 'main'}`;
    $('#push-btn .count').textContent = st?.remote && st.ahead ? String(st.ahead) : '';
    const git = $('#git-state');
    git.hidden = !st;
    git.classList.toggle('remote-missing', !!st && !st.remote);
    git.title = st ? (st.remote ? `Branch ${st.branch}, pushed to ${st.remote}` : `Branch ${st.branch}. Not on GitHub yet: Publish creates the repository.`) : '';
    $('#git-state .text').textContent = st ? `${st.branch}${st.remote ? '' : ' · local'}${st.behind ? ` · ${st.behind} behind` : ''}` : '';
  }

  private renderSidebar(): void {
    const s = this.session;
    if (!s) {
      clear($('#shards'));
      clear($('#library'));
      return;
    }
    const ctx = {
      session: s,
      shardId: this.shardId,
      openShard: (id: string) => void this.openShard(id),
      createShard: () => void this.createShard(),
      deleteShard: (id: string) => void this.deleteShard(id),
      addToShard: (shard: string, hashes: string[]) => void this.addToShard(shard, hashes),
      pickFiles: () => void this.pickFiles(),
      importDropped: (files: File[]) => void s.importFiles(files),
      removeFile: (hash: string) => void this.removeFile(hash),
      analyze: (hash: string) => void this.analyze(hash),
      viewFile: (hash: string) =>
        openViewer(hash, {
          session: s,
          shardId: this.shardId,
          openShard: (id) => void this.openShard(id),
          addToShard: (shard, hashes) => void this.addToShard(shard, hashes),
          analyze: (h) => void this.analyze(h),
          removeFile: (h) => void this.removeFile(h),
        }),
    };
    renderShards($('#shards'), ctx);
    renderLibrary($('#library'), ctx);
  }

  private renderLayers(): void {
    const recipe = this.session ? this.recipe() : null;
    renderLayers($('#layers-body'), {
      recipe,
      selected: this.selected,
      hidden: this.hiddenFor(this.shardId),
      focused: this.focused,
      select: (id) => {
        this.select(id);
        // Turn the shard so the item can be seen (it stays as far away).
        this.view?.reveal(id);
      },
      rename: (id, label) => this.rename(id, label),
      toggleHidden: (id) => this.toggleHidden(id),
      focus: (id) => {
        this.select(id);
        this.view?.focusItem(id);
      },
    });
  }

  private renderInspector(): void {
    const root = $('#inspector');
    const s = this.session;
    const recipe = this.recipe();
    if (!s || !recipe || !this.shardId) {
      clear(root, h('div', { class: 'inspector-empty' }, icon('shard'), h('p', {}, s ? 'Open or make a shard to edit it here.' : 'Nothing open.')));
      return;
    }
    if (this.selected && !recipe.items.some((i) => i.id === this.selected)) this.selected = null;
    const item = this.selected ? recipe.items.find((i) => i.id === this.selected) : undefined;
    const hash = item ? recipe.assets[item.asset]?.hash : undefined;
    renderInspector(root, {
      recipe,
      selected: this.selected,
      analyses: s.analysesFor(recipe),
      analysing: !!hash && s.analysing.has(hash),
      isDefault: (s.index.default ?? s.index.shards[0]?.id) === this.shardId,
      lastReply: this.lastReply?.shard === this.shardId ? this.lastReply : null,
      live: (r) => this.live(r),
      commit: (r) => this.commit(r),
      select: (id) => this.select(id),
      removeItem: (id) => {
        this.selected = id;
        this.removeSelected();
      },
      reanalyze: (h) => void this.analyze(h),
      relayout: () => {
        const r = this.shardId ? s.relayout(this.shardId) : null;
        if (r) void this.show(r);
      },
      makeDefault: () => this.shardId && void s.setDefaultShard(this.shardId),
      ask: (text) => this.ask(text),
    });
  }
}
