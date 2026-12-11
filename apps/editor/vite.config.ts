import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { type Plugin, defineConfig } from 'vite';

const SITE_DIST = resolve(import.meta.dirname, '../site/dist');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
};

/**
 * The browser stand-in has no project folders, so the demo project's site is
 * put together here the way the app's runtime sync does it: `index.html` and
 * `runtime/` from the site build, everything else from examples/demo-project.
 */
function demoSite(): Plugin {
  return {
    name: 'shards-demo-site',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        const m = /^\/demo-project\/(index\.html|runtime\/[^?#]+)?$/.exec(path);
        if (!m) return next();
        const rel = m[1] ?? 'index.html';
        const file = normalize(join(SITE_DIST, decodeURIComponent(rel)));
        if (!file.startsWith(SITE_DIST + sep)) return next();
        if (!existsSync(file) || !statSync(file).isFile()) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end('The site is not built: run `pnpm build:site` at the repository root, then reload.');
          return;
        }
        res.setHeader('Content-Type', TYPES[extname(file)] ?? 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-store');
        createReadStream(file).pipe(res);
      });
    },
  };
}

// The editor's webview. `pnpm tauri dev` runs this on port 1420; in a plain
// browser the same page runs against the in-memory backend, with the
// repository's demo project served at /demo-project/.
export default defineConfig({
  clearScreen: false,
  publicDir: '../../examples',
  plugins: [demoSite()],
  build: {
    outDir: 'dist',
    target: 'es2022',
    copyPublicDir: false,
    chunkSizeWarningLimit: 3000,
  },
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**'] },
  },
});
