/**
 * One open project: its shard index, recipes, library, analyses and
 * connection graph, read from and written to the project folder through the
 * backend. Every change to a shard is a new recipe (`@shards/core`'s pure
 * helpers), so undo is a list of recipes.
 */
import {
  type AssetRef,
  type IndexEntry,
  type MapPoint,
  type Recipe,
  type ShardIndex,
  INDEX_SCHEMA,
  addItem,
  freshSeed,
  newRecipe,
  removeItem,
  parseIndex,
  parseRecipe,
  recipePath,
  serializeRecipe,
} from '@shards/core';
import {
  type Analysis,
  type Graph,
  GRAPH_PATH,
  analysisPath,
  analyzeItem,
  buildGraph,
  layoutShard,
  parseAnalysis,
  parseGraph,
} from '@shards/intake';
import { type Backend, type LibraryEntry, type Project, kindOf } from './backend/types';
import { intakeHost } from './intake-host';

export type Listener = () => void;

/** A shard that shows a library file, and how many of its items do. */
export interface ShardUse {
  id: string;
  title: string;
  count: number;
}

const UNDO_LIMIT = 200;

/** The asset key a library file has inside every recipe: stable, so the same file is one asset. */
export const assetIdFor = (hash: string) => `h${hash.slice(0, 12)}`;

function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'shard'
  );
}

/** A file being imported: shown in the library from the moment it is dropped. */
export interface ImportRow {
  key: string;
  name: string;
  kind: LibraryEntry['kind'];
  /** What is happening: Waiting, Reading, Re-encoding, Copying, or Failed. */
  step: string;
  /** 0–1, or null where it cannot be measured. */
  progress: number | null;
  error?: string;
}

/** Where a file's analysis has got to. */
export interface AnalysisProgress {
  /** The step under way, as `analyzeItem` names it, or `waiting`. */
  step: string;
  done: number;
  total: number;
}

/** Imports that run at once: a long video does not hold up the photos dropped with it. */
const IMPORTS_AT_ONCE = 2;
/** Quick kinds first. */
const IMPORT_ORDER: Record<LibraryEntry['kind'], number> = { text: 0, photo: 1, audio: 2, model: 3, video: 4 };

export class Session {
  index: ShardIndex = { schema: INDEX_SCHEMA, shards: [] };
  readonly recipes = new Map<string, Recipe>();
  library: LibraryEntry[] = [];
  readonly analyses = new Map<string, Analysis>();
  graph: Graph | null = null;
  /** Hashes being analysed now, or waiting their turn. */
  readonly analysing = new Set<string>();
  /** Progress of each analysis in `analysing`. */
  readonly analysisProgress = new Map<string, AnalysisProgress>();
  /** Files being imported, in the order they were dropped. */
  readonly imports = new Map<string, ImportRow>();
  /** Folder URL the loopback server serves the project at. */
  base = '';

  private undo = new Map<string, Recipe[]>();
  private redo = new Map<string, Recipe[]>();
  private saveTimers = new Map<string, number>();
  private listeners = new Set<Listener>();
  private analysisQueue: { file: LibraryEntry; done: () => void }[] = [];
  private analysisRunner: Promise<void> | null = null;
  private importSeq = 0;

  private constructor(
    readonly backend: Backend,
    public project: Project,
    readonly log: (level: 'info' | 'warn' | 'error', message: string) => void,
  ) {}

  static async open(backend: Backend, project: Project, log: Session['log']): Promise<Session> {
    const s = new Session(backend, project, log);
    s.base = (await backend.previewUrl(project.id)).projectUrl;
    await s.reload();
    return s;
  }

  on(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    for (const fn of this.listeners) fn();
  }

  private progressListeners = new Set<Listener>();

  /** Progress of imports and analyses only: cheap to follow, and frequent. */
  onProgress(fn: Listener): () => void {
    this.progressListeners.add(fn);
    return () => this.progressListeners.delete(fn);
  }

  private progressed(): void {
    for (const fn of this.progressListeners) fn();
  }

  /** A URL for a file in the project (relative to its root). */
  url(path: string): string {
    return this.backend.localUrl?.(this.project.id, path) ?? new URL(path, this.base).href;
  }

  recipeFile(entry: IndexEntry): string {
    return `shards/${recipePath(entry)}`;
  }

  /** Asset paths in a recipe are relative to the recipe; this resolves one to a project path. */
  projectPathOf(shardId: string, assetPath: string): string {
    const entry = this.index.shards.find((s) => s.id === shardId);
    const recipeDir = entry ? this.recipeFile(entry).replace(/[^/]+$/, '') : `shards/${shardId}/`;
    const u = new URL(assetPath, `http://x/${recipeDir}`);
    return decodeURIComponent(u.pathname.slice(1));
  }

  async reload(): Promise<void> {
    const id = this.project.id;
    const read = async (path: string) => {
      const text = await this.backend.readText(id, path);
      return text ? JSON.parse(text) : null;
    };
    try {
      const idx = await read('shards/index.json');
      this.index = idx ? parseIndex(idx) : { schema: INDEX_SCHEMA, shards: [] };
    } catch (e) {
      this.log('error', `shards/index.json could not be read: ${e instanceof Error ? e.message : e}`);
    }
    this.recipes.clear();
    for (const entry of this.index.shards) {
      try {
        const json = await read(this.recipeFile(entry));
        if (json) this.recipes.set(entry.id, parseRecipe(json));
      } catch (e) {
        this.log('error', `${this.recipeFile(entry)}: ${e instanceof Error ? e.message : e}`);
      }
    }
    const lib = await read('library/index.json').catch(() => null);
    this.library = Array.isArray(lib?.files) ? lib.files : [];
    this.analyses.clear();
    await Promise.all(
      this.library.map(async (f) => {
        try {
          const json = await read(analysisPath(f.hash));
          if (json) this.analyses.set(f.hash, parseAnalysis(json));
        } catch {
          // A missing or outdated analysis is redone on request.
        }
      }),
    );
    try {
      const g = await read(GRAPH_PATH);
      this.graph = g ? parseGraph(g) : null;
    } catch {
      this.graph = null;
    }
    this.changed();
  }

  // ── shards ───────────────────────────────────────────────────────────────

  async createShard(title: string): Promise<string> {
    const taken = new Set(this.index.shards.map((s) => s.id));
    let id = slug(title);
    for (let n = 2; taken.has(id); n++) id = `${slug(title)}-${n}`;
    const recipe = newRecipe(id, title.trim() || 'Untitled shard', freshSeed());
    this.index = { ...this.index, shards: [...this.index.shards, { id, title: recipe.title }] };
    if (!this.index.default) this.index.default = id;
    this.recipes.set(id, recipe);
    await this.writeRecipe(id);
    await this.writeIndex();
    this.changed();
    return id;
  }

  async deleteShard(id: string): Promise<void> {
    const entry = this.index.shards.find((s) => s.id === id);
    if (!entry) return;
    this.index = {
      ...this.index,
      default: this.index.default === id ? this.index.shards.find((s) => s.id !== id)?.id : this.index.default,
      shards: this.index.shards.filter((s) => s.id !== id),
    };
    this.recipes.delete(id);
    await this.backend.remove(this.project.id, this.recipeFile(entry).replace(/\/recipe\.json$/, ''));
    await this.writeIndex();
    this.changed();
  }

  async moveShard(id: string, to: number): Promise<void> {
    const shards = [...this.index.shards];
    const from = shards.findIndex((s) => s.id === id);
    if (from < 0) return;
    const [entry] = shards.splice(from, 1);
    shards.splice(Math.max(0, Math.min(to, shards.length)), 0, entry);
    this.index = { ...this.index, shards };
    await this.writeIndex();
    this.changed();
  }

  /** Put shards at these places on the network map. */
  async placeShards(places: Record<string, MapPoint>): Promise<void> {
    this.index = { ...this.index, shards: this.index.shards.map((s) => (places[s.id] ? { ...s, at: places[s.id] } : s)) };
    await this.writeIndex();
    this.changed();
  }

  async setDefaultShard(id: string): Promise<void> {
    this.index = { ...this.index, default: id };
    await this.writeIndex();
    this.changed();
  }

  /** Replace a shard's recipe (validated), remember the old one for undo, save soon. */
  update(id: string, next: Recipe, options: { undoable?: boolean } = {}): Recipe {
    const prev = this.recipes.get(id);
    const recipe = parseRecipe(next);
    if (prev && options.undoable !== false) {
      const stack = this.undo.get(id) ?? [];
      stack.push(prev);
      if (stack.length > UNDO_LIMIT) stack.shift();
      this.undo.set(id, stack);
      this.redo.set(id, []);
    }
    this.recipes.set(id, recipe);
    if (prev && prev.title !== recipe.title) {
      this.index = { ...this.index, shards: this.index.shards.map((s) => (s.id === id ? { ...s, title: recipe.title } : s)) };
      void this.writeIndex();
    }
    this.scheduleSave(id);
    this.changed();
    return recipe;
  }

  canUndo(id: string): boolean {
    return (this.undo.get(id)?.length ?? 0) > 0;
  }

  canRedo(id: string): boolean {
    return (this.redo.get(id)?.length ?? 0) > 0;
  }

  undoStep(id: string, direction: 'undo' | 'redo'): Recipe | null {
    const from = (direction === 'undo' ? this.undo : this.redo).get(id) ?? [];
    const to = (direction === 'undo' ? this.redo : this.undo).get(id) ?? [];
    const target = from.pop();
    const current = this.recipes.get(id);
    if (!target || !current) return null;
    to.push(current);
    (direction === 'undo' ? this.redo : this.undo).set(id, to);
    this.recipes.set(id, target);
    this.scheduleSave(id);
    this.changed();
    return target;
  }

  private scheduleSave(id: string): void {
    clearTimeout(this.saveTimers.get(id));
    this.saveTimers.set(
      id,
      window.setTimeout(() => {
        this.saveTimers.delete(id);
        void this.writeRecipe(id).catch((e) => this.log('error', `Saving ${id} failed: ${e}`));
      }, 400),
    );
  }

  /** Write every pending change now (before a commit or preview). */
  async flush(): Promise<void> {
    const pending = [...this.saveTimers.keys()];
    for (const id of pending) {
      clearTimeout(this.saveTimers.get(id));
      this.saveTimers.delete(id);
      await this.writeRecipe(id);
    }
  }

  private async writeRecipe(id: string): Promise<void> {
    const recipe = this.recipes.get(id);
    const entry = this.index.shards.find((s) => s.id === id) ?? { id, title: recipe?.title ?? '' };
    if (!recipe) return;
    await this.backend.writeText(this.project.id, this.recipeFile(entry), serializeRecipe(recipe));
  }

  private async writeIndex(): Promise<void> {
    await this.backend.writeText(this.project.id, 'shards/index.json', JSON.stringify(this.index, null, 2) + '\n');
  }

  // ── library ──────────────────────────────────────────────────────────────

  /** Files from a browser drop or file picker. */
  importFiles(files: File[], onEntry?: (entry: LibraryEntry) => void): Promise<LibraryEntry[]> {
    return this.importAll(
      files.map((f) => ({ name: f.name, run: () => this.backend.importFile(this.project.id, f) })),
      onEntry,
    );
  }

  /** Files dropped on the app window, by path. */
  importPaths(paths: string[], onEntry?: (entry: LibraryEntry) => void): Promise<LibraryEntry[]> {
    return this.importAll(
      paths.map((p) => ({ name: p.split(/[\\/]/).pop() || p, run: (token: string) => this.backend.importPath(this.project.id, p, token) })),
      onEntry,
    );
  }

  /**
   * Show a row for every file at once, then import them a few at a time,
   * quick kinds first. Each finished file replaces its row in the library and
   * is passed to `onEntry`; analysis follows if it is turned on.
   */
  private async importAll(jobs: { name: string; run: (token: string) => Promise<LibraryEntry | null> }[], onEntry?: (entry: LibraryEntry) => void): Promise<LibraryEntry[]> {
    const rows: { row: ImportRow; run: (token: string) => Promise<LibraryEntry | null> }[] = [];
    for (const job of jobs) {
      const kind = kindOf(job.name);
      if (!kind) {
        this.log('warn', `Skipped ${job.name}: a shard cannot show this kind of file`);
        continue;
      }
      const row: ImportRow = { key: `i${++this.importSeq}-${Date.now().toString(36)}`, name: job.name, kind, step: 'Waiting', progress: null };
      this.imports.set(row.key, row);
      rows.push({ row, run: job.run });
    }
    if (!rows.length) return [];
    this.changed();
    const queue = [...rows].sort((a, b) => IMPORT_ORDER[a.row.kind] - IMPORT_ORDER[b.row.kind]);
    const out: LibraryEntry[] = [];
    const analyze = (await this.backend.getSettings().catch(() => null))?.ai.autoAnalyze ?? false;
    const worker = async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const { row } = job;
        row.step = 'Reading';
        this.progressed();
        try {
          const entry = await job.run(row.key);
          this.imports.delete(row.key);
          if (entry) {
            if (!this.library.some((f) => f.hash === entry.hash)) this.library = [...this.library, entry];
            out.push(entry);
            if (analyze && !this.analyses.has(entry.hash)) void this.analyze([entry.hash]);
            onEntry?.(entry);
          }
        } catch (e) {
          row.step = 'Failed';
          row.progress = null;
          row.error = e instanceof Error ? e.message : String(e);
          this.log('error', `${row.name}: ${row.error}`);
          // The row stays a while so the failure is seen where the file was.
          setTimeout(() => this.dismissImport(row.key), 12000);
        }
        this.changed();
      }
    };
    await Promise.all(Array.from({ length: Math.min(IMPORTS_AT_ONCE, queue.length) }, worker));
    return out;
  }

  /** Progress from the backend for task `import:<key>`. */
  importProgress(key: string, step: string | undefined, current: number, total: number): void {
    const row = this.imports.get(key);
    if (!row || row.step === 'Failed') return;
    if (step) row.step = step;
    row.progress = total > 0 ? Math.min(1, current / total) : null;
    this.progressed();
  }

  /** Take a failed import's row away. */
  dismissImport(key: string): void {
    if (this.imports.delete(key)) this.changed();
  }

  /** The asset keys in a recipe that point at a library file (by hash, or by path for assets saved without one). */
  private assetKeysFor(shardId: string, recipe: Recipe, hash: string): Set<string> {
    const file = this.library.find((f) => f.hash === hash);
    const keys = new Set<string>();
    for (const [key, a] of Object.entries(recipe.assets)) {
      if (a.hash === hash || (!a.hash && file && a.path && this.projectPathOf(shardId, a.path) === file.path)) keys.add(key);
    }
    return keys;
  }

  /** The shards a library file is in, in the index's order. */
  shardsUsing(hash: string): ShardUse[] {
    const out: ShardUse[] = [];
    for (const entry of this.index.shards) {
      const recipe = this.recipes.get(entry.id);
      if (!recipe) continue;
      const keys = this.assetKeysFor(entry.id, recipe, hash);
      const count = recipe.items.filter((i) => keys.has(i.asset)).length;
      if (count) out.push({ id: entry.id, title: recipe.title || entry.title || entry.id, count });
    }
    return out;
  }

  /** A recipe without the items that show a library file. */
  private without(shardId: string, recipe: Recipe, hash: string): Recipe {
    const keys = this.assetKeysFor(shardId, recipe, hash);
    if (!keys.size) return recipe;
    let next = recipe;
    for (const item of recipe.items) if (keys.has(item.asset)) next = removeItem(next, item.id);
    return next;
  }

  /**
   * Remove a file from the library, taking it out of every shard first: each
   * item that shows it goes, and the shards are saved before the file is
   * deleted. Their undo history loses it too, since undo cannot bring the
   * file back. Answers the shards that changed.
   */
  async removeFromLibrary(hash: string): Promise<string[]> {
    const changed: string[] = [];
    for (const { id } of this.shardsUsing(hash)) {
      const recipe = this.recipes.get(id)!;
      this.recipes.set(id, this.without(id, recipe, hash));
      for (const stacks of [this.undo, this.redo]) {
        const stack = stacks.get(id);
        if (stack) stacks.set(id, stack.map((r) => this.without(id, r, hash)));
      }
      clearTimeout(this.saveTimers.get(id));
      this.saveTimers.delete(id);
      await this.writeRecipe(id);
      changed.push(id);
    }
    await this.backend.libraryRemove(this.project.id, hash);
    await this.backend.remove(this.project.id, analysisPath(hash)).catch(() => {});
    this.library = this.library.filter((f) => f.hash !== hash);
    this.analyses.delete(hash);
    this.changed();
    return changed;
  }

  /**
   * Analyse library files (all AI steps their settings allow), one at a time,
   * then rebuild the graph once the queue is empty. Resolves when these files
   * are done.
   */
  async analyze(hashes: string[], options: { force?: boolean } = {}): Promise<void> {
    const todo = this.library.filter((f) => hashes.includes(f.hash) && !this.analysing.has(f.hash) && (options.force || !this.analyses.has(f.hash)));
    if (!todo.length) return;
    const finished = todo.map(
      (file) =>
        new Promise<void>((done) => {
          this.analysing.add(file.hash);
          this.analysisProgress.set(file.hash, { step: 'waiting', done: 0, total: 0 });
          this.analysisQueue.push({ file, done });
        }),
    );
    this.changed();
    this.analysisRunner ??= this.runAnalyses().finally(() => (this.analysisRunner = null));
    await Promise.all(finished);
  }

  private async runAnalyses(): Promise<void> {
    for (let job = this.analysisQueue.shift(); job; job = this.analysisQueue.shift()) {
      const f = job.file;
      try {
        if (!this.library.some((x) => x.hash === f.hash)) continue;
        const secrets = await this.backend.secretStatus();
        const settings = await this.backend.getSettings();
        const hasKey = (feature: string) => {
          const p = settings.ai.features[feature]?.provider;
          return p === 'local' || (p === 'anthropic' && secrets.anthropic) || (p === 'openai' && secrets.openai);
        };
        const ai = {
          text: hasKey('analysis.text'),
          vision: hasKey('analysis.vision'),
          transcription: hasKey('transcription'),
          embedding: hasKey('embedding'),
        };
        const host = intakeHost(this.backend, this.project.id, f, this.url(f.path), this.log);
        const analysis = await analyzeItem(host, { hash: f.hash, kind: f.kind, name: f.name }, {
          ai,
          previous: this.analyses.get(f.hash),
          onProgress: (p) => {
            this.analysisProgress.set(f.hash, p);
            this.progressed();
          },
        });
        if (!this.library.some((x) => x.hash === f.hash)) continue;
        this.analyses.set(f.hash, analysis);
        await this.backend.writeText(this.project.id, analysisPath(f.hash), JSON.stringify(analysis, null, 2) + '\n');
        const cost = analysis.steps.reduce((s, x) => s + (x.costUsd ?? 0), 0);
        this.log('info', `Analysed ${f.name}${cost ? ` ($${cost.toFixed(4)})` : ''}: ${analysis.summary || 'no summary'}`);
      } catch (e) {
        this.log('error', `${f.name}: analysis failed: ${e instanceof Error ? e.message : e}`);
      } finally {
        this.analysing.delete(f.hash);
        this.analysisProgress.delete(f.hash);
        this.changed();
        job.done();
      }
    }
    await this.rebuildGraph();
  }

  async rebuildGraph(): Promise<void> {
    this.graph = buildGraph([...this.analyses.values()]);
    await this.backend.writeText(this.project.id, GRAPH_PATH, JSON.stringify(this.graph, null, 2) + '\n');
    this.changed();
  }

  /** Analyses keyed by a recipe's asset ids, for layout and AI requests. */
  analysesFor(recipe: Recipe): Map<string, Analysis> {
    const out = new Map<string, Analysis>();
    for (const [id, a] of Object.entries(recipe.assets)) {
      const found = a.hash ? this.analyses.get(a.hash) : undefined;
      if (found) out.set(id, found);
    }
    return out;
  }

  /**
   * Put library files into a shard. Items already in the shard stay where
   * they are; the new ones get a first-pass placement from the connection
   * graph (or the default spiral where nothing is analysed yet).
   */
  addToShard(shardId: string, hashes: string[]): Recipe {
    let recipe = this.recipes.get(shardId);
    if (!recipe) throw new Error(`No shard ${shardId}`);
    const before = new Set(recipe.items.map((i) => i.id));
    const entries = this.library.filter((f) => hashes.includes(f.hash));
    let draft: Recipe = recipe;
    for (const f of entries) {
      const asset: AssetRef = {
        kind: f.kind,
        path: `../../${f.path}`,
        name: f.name,
        hash: f.hash,
        meta: f.kind === 'model' ? { format: f.ext === 'fbx' ? 'fbx' : f.ext === 'gltf' ? 'gltf' : 'glb' } : {},
      };
      // A seeded item id and the kind's default style; the layout below may change the style.
      draft = addItem(draft, assetIdFor(f.hash), asset, { label: f.name.replace(/\.[^.]+$/, '') });
    }
    const analyses = this.analysesFor(draft);
    if (analyses.size > 0) {
      const result = layoutShard(draft, analyses, { fixed: before });
      draft = result.recipe;
      for (const note of result.notes) this.log('info', note);
    }
    recipe = this.update(shardId, draft);
    return recipe;
  }

  /** Re-run the first-pass layout on a whole shard (or on everything but `keep`). */
  relayout(shardId: string, keep: string[] = []): Recipe | null {
    const recipe = this.recipes.get(shardId);
    if (!recipe) return null;
    const result = layoutShard(recipe, this.analysesFor(recipe), { fixed: keep });
    for (const note of result.notes) this.log('info', note);
    return this.update(shardId, result.recipe);
  }

  async saveProjectEditorState(state: Record<string, unknown>): Promise<void> {
    const text = await this.backend.readText(this.project.id, 'shards.project.json');
    const json = text ? JSON.parse(text) : { schema: 'shards.project/1', name: this.project.name };
    json.editor = { ...(json.editor ?? {}), ...state };
    await this.backend.writeText(this.project.id, 'shards.project.json', JSON.stringify(json, null, 2) + '\n');
  }
}
