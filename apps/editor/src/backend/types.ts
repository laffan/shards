/**
 * What the editor's interface asks of the machine it runs on. In the app this
 * is the Rust side (`src-tauri/src/lib.rs`, through `invoke`); in a plain
 * browser (`pnpm dev`, the Playwright checks) it is an in-memory stand-in
 * (`mock.ts`). The interface never sees an API key or token: it can save one
 * and ask whether one is saved, nothing else.
 */
import type { StructuredRequest, Transcript } from '@shards/intake';

export interface Project {
  id: string;
  name: string;
  path: string;
  createdAt: number;
}

export interface LibraryEntry {
  hash: string;
  name: string;
  kind: 'text' | 'photo' | 'video' | 'audio' | 'model';
  ext: string;
  size: number;
  /** Relative to the project root: `library/files/<hash16>.<ext>`. */
  path: string;
  addedAt: number;
}

/** Extensions a shard can show, and their kind (as the Rust side's `kind_of`). */
const KINDS: Record<string, LibraryEntry['kind']> = {
  txt: 'text', md: 'text', markdown: 'text', rtf: 'text',
  jpg: 'photo', jpeg: 'photo', png: 'photo', webp: 'photo', gif: 'photo', avif: 'photo', heic: 'photo',
  mp4: 'video', m4v: 'video', mov: 'video', webm: 'video',
  mp3: 'audio', wav: 'audio', m4a: 'audio', aac: 'audio', ogg: 'audio', flac: 'audio',
  glb: 'model', gltf: 'model', fbx: 'model',
};

/** The kind of library file a name stands for, or null when a shard cannot show it. */
export function kindOf(name: string): LibraryEntry['kind'] | null {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? null : KINDS[name.slice(dot + 1).toLowerCase()] ?? null;
}

export interface FileEntry {
  path: string;
  size: number;
  dir: boolean;
}

export interface Change {
  path: string;
  kind: 'modified' | 'added' | 'deleted' | 'renamed' | 'conflicted';
}

export interface CommitInfo {
  id: string;
  short: string;
  summary: string;
  author: string;
  time: number;
}

export interface RepoStatus {
  branch: string;
  head: CommitInfo | null;
  ahead: number;
  behind: number;
  hasUpstream: boolean;
  remote: string | null;
  changes: Change[];
}

export type PullOutcome =
  | { kind: 'upToDate' }
  | { kind: 'noUpstream' }
  | { kind: 'fastForward'; commits: number }
  | { kind: 'merged'; commits: number };

export interface Assignment {
  provider: 'anthropic' | 'openai' | 'local';
  model: string;
  effort?: string;
}

export interface Settings {
  appearance: { theme: 'system' | 'light' | 'dark'; fontSize: number };
  git: { name: string; email: string; githubLogin: string };
  ai: {
    features: Record<string, Assignment>;
    autoAnalyze: boolean;
    whisperCli: string;
    whisperModel: string;
  };
}

export interface SecretStatus {
  github: boolean;
  anthropic: boolean;
  openai: boolean;
}

export interface Model {
  provider: 'anthropic' | 'openai' | 'local';
  id: string;
  label: string;
  kind: 'chat' | 'transcribe' | 'embed';
  vision: boolean;
  effort: boolean;
  fallbacks: boolean;
  input: number;
  cachedInput: number;
  output: number;
  longContext: number | null;
  longInput: number;
  longOutput: number;
  perMinute: number;
  timestamps: boolean;
  note: string;
}

export interface UsageSummary {
  totalUsd: number;
  calls: number;
  monthUsd: number;
  byProvider: Record<string, number>;
  byFeature: Record<string, number>;
  byModel: Record<string, number>;
  since: number | null;
}

export interface Billing {
  provider: string;
  model: string;
  costUsd: number;
}

export interface LogEvent {
  level: 'debug' | 'info' | 'warn' | 'error';
  source: string;
  message: string;
  projectId: string | null;
  progress: {
    task: string;
    label: string;
    current: number;
    total: number;
    unit: string;
    done: boolean;
    /** The stage of a longer job this belongs to (an import: "Reading", "Re-encoding", "Copying"). */
    step?: string;
  } | null;
}

export interface PreviewInfo {
  /** `http://127.0.0.1:<port>/<token>/` */
  base: string;
  /** Where this project's `index.html` is served; ends with `/`. */
  projectUrl: string;
}

export interface Published {
  repository: string;
  siteUrl: string | null;
  pagesError: string | null;
}

export interface Backend {
  /** 'tauri' in the app, 'mock' in a browser. */
  readonly kind: 'tauri' | 'mock';
  platform(): Promise<string>;

  getSettings(): Promise<Settings>;
  saveSettings(settings: Settings): Promise<void>;
  secretStatus(): Promise<SecretStatus>;
  setAiKey(provider: 'anthropic' | 'openai', key: string): Promise<SecretStatus>;
  checkAiKey(provider: 'anthropic' | 'openai'): Promise<void>;
  githubSignIn(token: string): Promise<string>;
  githubSignOut(): Promise<void>;

  aiCatalog(): Promise<Model[]>;
  aiUsage(): Promise<UsageSummary>;
  aiStructured(projectId: string | null, request: StructuredRequest): Promise<{ json: unknown } & Billing>;
  aiTranscribe(projectId: string | null, wav: Uint8Array): Promise<{ transcript: Transcript } & Billing>;
  aiEmbed(projectId: string | null, texts: string[]): Promise<{ vectors: number[][] } & Billing>;

  projects(): Promise<Project[]>;
  createProject(name: string): Promise<Project>;
  openFolder(path: string): Promise<Project>;
  cloneProject(url: string): Promise<Project>;
  renameProject(id: string, name: string): Promise<Project>;
  deleteProject(id: string, deleteFiles: boolean): Promise<boolean>;
  syncRuntime(id: string): Promise<boolean>;

  readText(id: string, path: string): Promise<string | null>;
  writeText(id: string, path: string, text: string): Promise<void>;
  remove(id: string, path: string): Promise<void>;
  list(id: string, path: string): Promise<FileEntry[]>;

  importPaths(id: string, paths: string[]): Promise<LibraryEntry[]>;
  /**
   * One file by path; its progress comes as log events for task
   * `import:<token>`. Null when a shard cannot show that kind of file.
   */
  importPath(id: string, path: string, token: string): Promise<LibraryEntry | null>;
  importFile(id: string, file: File): Promise<LibraryEntry>;
  libraryRemove(id: string, hash: string): Promise<void>;

  gitStatus(id: string): Promise<RepoStatus>;
  gitLog(id: string, limit: number): Promise<CommitInfo[]>;
  gitCommit(id: string, message: string, paths?: string[]): Promise<RepoStatus>;
  gitPull(id: string): Promise<PullOutcome>;
  gitPush(id: string): Promise<RepoStatus>;
  gitSetRemote(id: string, url: string): Promise<RepoStatus>;
  githubPublish(id: string, name: string, isPrivate: boolean): Promise<Published>;

  previewUrl(id: string): Promise<PreviewInfo>;
  /** The in-app preview, laid over a rectangle of the page. Desktop only. */
  previewShow(url: string, rect: DOMRect): Promise<void>;
  previewBounds(rect: DOMRect): Promise<void>;
  previewReload(): Promise<void>;
  previewHide(): Promise<void>;
  openExternal(url: string): Promise<void>;
  /**
   * A URL for a project file that is not on the loopback server (the browser
   * stand-in keeps imported files as blobs). Undefined: use the server.
   */
  localUrl?(id: string, path: string): string | undefined;

  /**
   * Save an export (a picture or a video) where the person chooses, with the
   * system's save dialog; in a browser, a download. Null when cancelled,
   * else where it went.
   */
  saveExport(name: string, bytes: Uint8Array): Promise<string | null>;

  /** Pick files or a folder with the system dialog. */
  pickFiles(): Promise<string[] | null>;
  pickFolder(): Promise<string | null>;
  confirm(message: string, title?: string): Promise<boolean>;

  /** Console lines and progress from the backend. */
  onLog(fn: (e: LogEvent) => void): () => void;
  /** Files dropped on the window from the desktop (paths). The browser uses DataTransfer instead. */
  onDropPaths(fn: (paths: string[], at: { x: number; y: number }) => void): () => void;
}
