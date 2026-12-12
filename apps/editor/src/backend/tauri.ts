/** The app's backend: every call is a Tauri command in `src-tauri/src/lib.rs`. */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { confirm, open } from '@tauri-apps/plugin-dialog';
import type { Backend, LogEvent } from './types';

const enc = (s: string) => encodeURIComponent(s);

export function tauriBackend(): Backend {
  return {
    kind: 'tauri',
    platform: () => invoke('platform'),

    getSettings: () => invoke('get_settings'),
    saveSettings: (settings) => invoke('save_settings', { settings }),
    secretStatus: () => invoke('secret_status'),
    setAiKey: (provider, key) => invoke('set_ai_key', { provider, key }),
    checkAiKey: (provider) => invoke('check_ai_key', { provider }),
    githubSignIn: (token) => invoke('github_sign_in', { token }),
    githubSignOut: () => invoke('github_sign_out'),

    aiCatalog: () => invoke('ai_catalog'),
    aiUsage: () => invoke('ai_usage'),
    aiStructured: (projectId, request) => invoke('ai_structured', { projectId, request }),
    // WAV bytes go as the raw request body, not as a JSON array of numbers.
    aiTranscribe: (projectId, wav) => invoke('ai_transcribe', wav, { headers: { 'x-project': enc(projectId ?? '') } }),
    aiEmbed: (projectId, texts) => invoke('ai_embed', { projectId, texts }),

    projects: () => invoke('projects_list'),
    createProject: (name) => invoke('project_create', { name }),
    openFolder: (path) => invoke('project_open_folder', { path }),
    cloneProject: (url) => invoke('project_clone', { url }),
    renameProject: (id, name) => invoke('project_rename', { id, name }),
    deleteProject: (id, deleteFiles) => invoke('project_delete', { id, deleteFiles }),
    syncRuntime: (id) => invoke('project_sync_runtime', { id }),

    readText: (id, path) => invoke('file_read', { id, path }),
    writeText: (id, path, text) => invoke('file_write', { id, path, text }),
    remove: (id, path) => invoke('file_remove', { id, path }),
    list: (id, path) => invoke('file_list', { id, path }),

    importPaths: (id, paths) => invoke('library_import', { id, paths }),
    importPath: (id, path, token) => invoke('library_import_one', { id, path, token }),
    importFile: async (id, file) =>
      invoke('library_import_bytes', new Uint8Array(await file.arrayBuffer()), {
        headers: { 'x-project': enc(id), 'x-name': enc(file.name) },
      }),
    libraryRemove: (id, hash) => invoke('library_remove', { id, hash }),

    gitStatus: (id) => invoke('git_status', { id }),
    gitLog: (id, limit) => invoke('git_log', { id, limit }),
    gitCommit: (id, message, paths = []) => invoke('git_commit', { id, message, paths }),
    gitPull: (id) => invoke('git_pull', { id }),
    gitPush: (id) => invoke('git_push', { id }),
    gitSetRemote: (id, url) => invoke('git_set_remote', { id, url }),
    githubPublish: (id, name, isPrivate) => invoke('github_publish', { id, name, private: isPrivate }),

    previewUrl: (id) => invoke('preview_url', { id }),
    previewShow: (url, r) => invoke('preview_show', { url, x: r.x, y: r.y, w: r.width, h: r.height }),
    previewBounds: (r) => invoke('preview_bounds', { x: r.x, y: r.y, w: r.width, h: r.height }),
    previewReload: () => invoke('preview_reload'),
    previewHide: () => invoke('preview_hide'),
    openExternal: (url) => invoke('open_external', { url }),

    saveExport: (name, bytes) => invoke('save_export', bytes, { headers: { 'x-name': enc(name) } }),

    pickFiles: async () => {
      const picked = await open({
        multiple: true,
        title: 'Add to the library',
        filters: [
          {
            name: 'Media',
            extensions: ['txt', 'md', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'avif', 'mp4', 'mov', 'm4v', 'webm', 'mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'glb', 'gltf', 'fbx'],
          },
        ],
      });
      return picked ? (Array.isArray(picked) ? picked : [picked]) : null;
    },
    pickFolder: async () => {
      const picked = await open({ directory: true, title: 'Open a project folder' });
      return typeof picked === 'string' ? picked : null;
    },
    confirm: (message, title) => confirm(message, { title: title ?? 'Shards', kind: 'warning' }),

    onLog: (fn) => {
      let stop: (() => void) | null = null;
      let stopped = false;
      void listen<LogEvent>('log', (e) => fn(e.payload)).then((u) => {
        if (stopped) u();
        else stop = u;
      });
      return () => {
        stopped = true;
        stop?.();
      };
    },
    onDropPaths: (fn) => {
      let stop: (() => void) | null = null;
      let stopped = false;
      void getCurrentWebview()
        .onDragDropEvent((e) => {
          if (e.payload.type === 'drop') {
            const ratio = window.devicePixelRatio || 1;
            fn(e.payload.paths, { x: e.payload.position.x / ratio, y: e.payload.position.y / ratio });
          }
        })
        .then((u) => {
          if (stopped) u();
          else stop = u;
        });
      return () => {
        stopped = true;
        stop?.();
      };
    },
  };
}

export function inTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}
