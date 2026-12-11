import { defineConfig } from 'vite';

// The site is published at the root of a project repository, next to
// `shards/` and `library/`, so everything is relative. In development the
// demo project stands in for that repository.
export default defineConfig({
  base: './',
  publicDir: process.env.SHARDS_PROJECT ?? '../../examples/demo-project',
  build: {
    outDir: 'dist',
    target: 'es2022',
    // Assets only: a project's own files are copied in at publish time.
    copyPublicDir: process.env.SHARDS_COPY_PROJECT === '1',
    chunkSizeWarningLimit: 2000,
  },
  server: { port: 5173 },
});
