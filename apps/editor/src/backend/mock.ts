/**
 * The editor in a plain browser: everything in memory, nothing saved. Used by
 * `pnpm dev` outside Tauri and by the Playwright checks. It starts with one
 * project, the repository's demo project, which Vite serves at
 * `/demo-project/`; imported files become blob URLs.
 *
 * AI calls are answered locally with plausible, clearly marked stand-ins, so
 * the whole flow (analysis, layout, AI edit requests) can be exercised
 * without keys or cost. Transcription and embeddings are refused, which is
 * what the intake pipeline does when a feature has no model: it falls back
 * to its local methods.
 */
import { type Analysis, type StructuredRequest, HASHED_MODEL, guessEntities, colorWords } from '@shards/intake';
import type {
  Backend,
  Change,
  CommitInfo,
  LibraryEntry,
  LogEvent,
  Model,
  Project,
  RepoStatus,
  SecretStatus,
  Settings,
  UsageSummary,
} from './types';

const DEMO_ID = 'demo';
const DEMO_BASE = new URL('/demo-project/', location.href).href;

const KINDS: Record<string, LibraryEntry['kind']> = {
  txt: 'text', md: 'text',
  jpg: 'photo', jpeg: 'photo', png: 'photo', webp: 'photo', gif: 'photo', avif: 'photo',
  mp4: 'video', mov: 'video', m4v: 'video', webm: 'video',
  mp3: 'audio', wav: 'audio', m4a: 'audio', aac: 'audio', ogg: 'audio', flac: 'audio',
  glb: 'model', gltf: 'model', fbx: 'model',
};

interface MockProject {
  meta: Project;
  /** Remote files served over HTTP (the demo); null for a new project. */
  base: string | null;
  files: Map<string, string>;
  blobs: Map<string, string>;
  deleted: Set<string>;
  changed: Set<string>;
  commits: CommitInfo[];
  remote: string | null;
}

const CATALOG: Model[] = [
  ['anthropic', 'claude-opus-5-5', 'Claude Opus 5.5', 4, 0.2, 20],
  ['anthropic', 'claude-sonnet-5-5', 'Claude Sonnet 5.5', 2, 0.1, 10],
  ['anthropic', 'claude-haiku-5-5', 'Claude Haiku 5.5', 0.1, 0.01, 0.5],
  ['openai', 'gpt-6.2-sol', 'GPT-6.2 Sol', 2, 0.1, 10],
].map(([provider, id, label, input, cachedInput, output]) => ({
  provider: provider as Model['provider'],
  id: id as string,
  label: label as string,
  kind: 'chat' as const,
  vision: true,
  effort: provider === 'anthropic',
  fallbacks: provider === 'anthropic',
  input: input as number,
  cachedInput: cachedInput as number,
  output: output as number,
  longContext: null,
  longInput: 0,
  longOutput: 0,
  perMinute: 0,
  timestamps: false,
  note: '',
}));
CATALOG.push(
  { ...CATALOG[0], provider: 'openai', id: 'whisper-1', label: 'Whisper', kind: 'transcribe', vision: false, effort: false, fallbacks: false, input: 0, cachedInput: 0, output: 0, perMinute: 0.006, timestamps: true },
  { ...CATALOG[0], provider: 'openai', id: 'text-embedding-3-small', label: 'text-embedding-3-small', kind: 'embed', vision: false, effort: false, fallbacks: false, input: 0.02, cachedInput: 0, output: 0 },
);

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A stand-in analysis built from the request's own text. */
function fakeAnalysis(req: StructuredRequest): Record<string, unknown> {
  const text = req.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
  const images = req.parts.filter((p) => p.type === 'image').length;
  const entities = guessEntities(text).slice(0, 6).map((e) => ({ name: e.name, type: e.type, salience: e.salience }));
  const palette = colorWords(text).slice(0, 4).map((c, i) => ({ color: c.color, weight: 0.4 / (i + 1), name: c.name }));
  return {
    summary: `[browser stand-in] ${images ? `${images} image(s); ` : ''}${text.slice(0, 120).replace(/\s+/g, ' ')}`,
    entities,
    palette,
    mood: { valence: 0.1, arousal: 0.4, tags: ['quiet'] },
    themes: ['memory'],
    timestamps: [],
    faces: { count: 0, notes: '' },
  };
}

function fakeAssist(req: StructuredRequest): Record<string, unknown> {
  const text = req.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
  const ask = (/Request:\s*([\s\S]*)$/.exec(text)?.[1] ?? '').toLowerCase();
  const selected = /Selected items?:\s*([a-z0-9_-]+)/i.exec(text)?.[1];
  const ops: { target: string; path: string; value: string }[] = [];
  if (/more|stronger|wild|distort/.test(ask) && selected) ops.push({ target: `item:${selected}`, path: 'distortion', value: '0.85' });
  if (/calm|less|gentle/.test(ask) && selected) ops.push({ target: `item:${selected}`, path: 'distortion', value: '0.15' });
  if (/thorn/.test(ask)) ops.push({ target: 'thorns', path: 'count', value: '160' });
  if (/glow|bright/.test(ask)) ops.push({ target: 'core', path: 'intensity', value: '10' });
  return {
    reply: ops.length ? '[browser stand-in] Made the change.' : '[browser stand-in] Try "more distortion", "calmer", "more thorns" or "brighter core".',
    operations: ops,
  };
}

export function mockBackend(): Backend {
  let settings: Settings = {
    appearance: { theme: 'system', fontSize: 13 },
    git: { name: '', email: '', githubLogin: '' },
    ai: {
      features: {
        'analysis.text': { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' },
        'analysis.vision': { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' },
        transcription: { provider: 'openai', model: 'whisper-1' },
        embedding: { provider: 'openai', model: 'text-embedding-3-small' },
        assist: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' },
      },
      autoAnalyze: true,
      whisperCli: '',
      whisperModel: '',
    },
  };
  const secrets: SecretStatus = { github: false, anthropic: true, openai: false };
  const usage: UsageSummary = { totalUsd: 0, calls: 0, monthUsd: 0, byProvider: {}, byFeature: {}, byModel: {}, since: null };
  const logs = new Set<(e: LogEvent) => void>();
  const log = (level: LogEvent['level'], source: string, message: string, projectId: string | null = null) => {
    for (const fn of logs) fn({ level, source, message, projectId, progress: null });
  };
  const projects = new Map<string, MockProject>();
  projects.set(DEMO_ID, {
    meta: { id: DEMO_ID, name: 'Demo project', path: '(browser) examples/demo-project', createdAt: Date.now() },
    base: DEMO_BASE,
    files: new Map(),
    blobs: new Map(),
    deleted: new Set(),
    changed: new Set(),
    commits: [{ id: '0'.repeat(40), short: '0000000', summary: 'Demo project', author: 'Shards', time: Date.now() }],
    remote: null,
  });
  const get = (id: string) => {
    const p = projects.get(id);
    if (!p) throw new Error(`There is no project ${id}`);
    return p;
  };
  const touch = (p: MockProject, path: string) => p.changed.add(path);
  const status = (p: MockProject): RepoStatus => ({
    branch: 'main',
    head: p.commits[0] ?? null,
    ahead: p.remote ? p.commits.length - 1 : 0,
    behind: 0,
    hasUpstream: !!p.remote,
    remote: p.remote,
    changes: [...p.changed].sort().map((path): Change => ({ path, kind: p.deleted.has(path) ? 'deleted' : 'modified' })),
  });
  async function readText(id: string, path: string): Promise<string | null> {
    const p = get(id);
    if (p.deleted.has(path)) return null;
    const own = p.files.get(path);
    if (own !== undefined) return own;
    if (!p.base) return null;
    const res = await fetch(new URL(path, p.base));
    if (!res.ok || (res.headers.get('content-type') ?? '').includes('text/html')) return null;
    return res.text();
  }
  async function libraryIndex(id: string): Promise<{ schema: string; files: LibraryEntry[] }> {
    const text = await readText(id, 'library/index.json');
    return text ? JSON.parse(text) : { schema: 'shards.library/1', files: [] };
  }
  const later = <T>(value: T) => new Promise<T>((r) => setTimeout(() => r(value), 30));

  return {
    kind: 'mock',
    platform: async () => 'browser',
    getSettings: async () => structuredClone(settings),
    saveSettings: async (s) => {
      settings = structuredClone(s);
    },
    secretStatus: async () => ({ ...secrets }),
    setAiKey: async (provider, key) => {
      secrets[provider] = key.trim().length > 0;
      log('info', 'ai', key ? `Saved the ${provider} key (browser stand-in: kept in memory only)` : `Deleted the ${provider} key`);
      return { ...secrets };
    },
    checkAiKey: async (provider) => {
      if (!secrets[provider]) throw new Error(`No ${provider} key is saved.`);
    },
    githubSignIn: async (token) => {
      if (!token.trim()) throw new Error('Paste a token first');
      secrets.github = true;
      settings.git.githubLogin = 'browser-user';
      return 'browser-user';
    },
    githubSignOut: async () => {
      secrets.github = false;
      settings.git.githubLogin = '';
    },

    aiCatalog: async () => CATALOG,
    aiUsage: async () => structuredClone(usage),
    aiStructured: async (projectId, req) => {
      const a = settings.ai.features[req.feature];
      log('info', 'ai', `${req.feature} → ${a.provider} ${a.model} (browser stand-in, no call made)`, projectId);
      const json = req.schemaName === 'shard_edit' ? fakeAssist(req) : fakeAnalysis(req);
      usage.calls++;
      usage.since ??= Date.now();
      usage.byFeature[req.feature] = (usage.byFeature[req.feature] ?? 0) + 0;
      usage.byModel[`${a.provider}/${a.model}`] = (usage.byModel[`${a.provider}/${a.model}`] ?? 0) + 0;
      usage.byProvider[a.provider] = (usage.byProvider[a.provider] ?? 0) + 0;
      return later({ json, provider: a.provider, model: `${a.model} (stand-in)`, costUsd: 0 });
    },
    aiTranscribe: async () => {
      throw new Error('Transcription needs the app (the browser stand-in makes no AI calls).');
    },
    aiEmbed: async () => {
      throw new Error(`Embeddings need the app; the local ${HASHED_MODEL} embedding is used instead.`);
    },

    projects: async () => [...projects.values()].map((p) => p.meta),
    createProject: async (name) => {
      const id = `p${projects.size}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30)}`;
      const files = new Map<string, string>([
        ['shards.project.json', JSON.stringify({ schema: 'shards.project/1', name, editor: {} }, null, 2)],
        ['shards/index.json', JSON.stringify({ schema: 'shards.index/1', shards: [] }, null, 2)],
        ['library/index.json', JSON.stringify({ schema: 'shards.library/1', files: [] }, null, 2)],
      ]);
      const p: MockProject = {
        meta: { id, name, path: `(browser) ${id}`, createdAt: Date.now() },
        base: null,
        files,
        blobs: new Map(),
        deleted: new Set(),
        changed: new Set(),
        commits: [{ id: 'f'.repeat(40), short: 'fffffff', summary: `Start ${name}`, author: 'You', time: Date.now() }],
        remote: null,
      };
      projects.set(id, p);
      log('info', 'files', `Created project ${name} (browser stand-in)`);
      return p.meta;
    },
    openFolder: async () => {
      throw new Error('Opening folders needs the app.');
    },
    cloneProject: async () => {
      throw new Error('Cloning needs the app.');
    },
    renameProject: async (id, name) => {
      const p = get(id);
      p.meta = { ...p.meta, name };
      return p.meta;
    },
    deleteProject: async (id) => {
      projects.delete(id);
      return true;
    },
    syncRuntime: async () => false,

    readText,
    writeText: async (id, path, text) => {
      const p = get(id);
      p.files.set(path, text);
      p.deleted.delete(path);
      touch(p, path);
    },
    remove: async (id, path) => {
      const p = get(id);
      p.files.delete(path);
      p.deleted.add(path);
      touch(p, path);
    },
    list: async (id, path) => {
      const p = get(id);
      const prefix = path ? `${path.replace(/\/$/, '')}/` : '';
      return [...p.files.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ path: k, size: p.files.get(k)!.length, dir: false }));
    },

    importPaths: async () => {
      throw new Error('Importing by path needs the app; drop files instead.');
    },
    importFile: async (id, file) => {
      const p = get(id);
      const ext = (file.name.split('.').pop() ?? '').toLowerCase();
      const kind = KINDS[ext];
      if (!kind) throw new Error(`${file.name}: not a kind of file a shard can show`);
      const hash = hex(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
      const index = await libraryIndex(id);
      const existing = index.files.find((f) => f.hash === hash);
      if (existing) return existing;
      const path = `library/files/${hash.slice(0, 16)}.${ext}`;
      p.blobs.set(path, URL.createObjectURL(file));
      if (kind === 'text') p.files.set(path, await file.text());
      const entry: LibraryEntry = { hash, name: file.name, kind, ext, size: file.size, path, addedAt: Date.now() };
      index.files.push(entry);
      p.files.set('library/index.json', JSON.stringify(index, null, 2));
      touch(p, path);
      touch(p, 'library/index.json');
      log('info', 'files', `Added ${file.name} to the library`, id);
      return entry;
    },
    libraryRemove: async (id, hash) => {
      const p = get(id);
      const index = await libraryIndex(id);
      index.files = index.files.filter((f) => f.hash !== hash);
      p.files.set('library/index.json', JSON.stringify(index, null, 2));
      touch(p, 'library/index.json');
    },

    gitStatus: async (id) => status(get(id)),
    gitLog: async (id, limit) => get(id).commits.slice(0, limit),
    gitCommit: async (id, message) => {
      const p = get(id);
      if (!message.trim()) throw new Error('Write a commit message first');
      if (p.changed.size === 0) throw new Error('Nothing to commit');
      const n = Math.floor(Math.random() * 0xfffffff).toString(16).padStart(7, '0');
      p.commits.unshift({ id: n.repeat(6).slice(0, 40), short: n, summary: message.split('\n')[0], author: 'You', time: Date.now() });
      log('info', 'git', `Committed ${p.changed.size} file(s): ${message.split('\n')[0]}`, id);
      p.changed.clear();
      return status(p);
    },
    gitPull: async () => ({ kind: 'noUpstream' }),
    gitPush: async (id) => {
      const p = get(id);
      if (!p.remote) throw new Error('This project has no GitHub repository yet. Connect one first.');
      log('info', 'git', `Pushed main (browser stand-in: nothing left this tab)`, id);
      return status(p);
    },
    gitSetRemote: async (id, url) => {
      const p = get(id);
      p.remote = url;
      return status(p);
    },
    githubPublish: async () => {
      throw new Error('Publishing needs the app and a GitHub token.');
    },

    // Only the demo project exists on disk, so only it can be previewed, and
    // the preview shows its files as saved there, not the edits held here.
    previewUrl: async (id) => {
      const p = get(id);
      if (!p.base) throw new Error('In the browser stand-in only the demo project can be previewed; use the app for others.');
      return { base: p.base, projectUrl: p.base };
    },
    previewShow: async () => {},
    previewBounds: async () => {},
    previewReload: async () => {},
    previewHide: async () => {},
    openExternal: async (url) => {
      window.open(url, '_blank', 'noopener');
    },
    localUrl: (id, path) => projects.get(id)?.blobs.get(path),

    pickFiles: async () => null,
    pickFolder: async () => null,
    saveExport: async (name, bytes) => {
      const type = name.endsWith('.png') ? 'image/png' : name.endsWith('.jpg') ? 'image/jpeg' : name.endsWith('.webm') ? 'video/webm' : 'video/mp4';
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
      const a = Object.assign(document.createElement('a'), { href: url, download: name });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      return name;
    },
    confirm: async (message) => window.confirm(message),
    onLog: (fn) => {
      logs.add(fn);
      return () => logs.delete(fn);
    },
    onDropPaths: () => () => {},
  };
}

export type { Analysis };
