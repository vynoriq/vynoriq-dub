import { defineConfig } from 'vite';

// The app loads from file:// inside Electron, so every path must be relative.
export default defineConfig({
  base: './',
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022' },
  server: { fs: { allow: ['..', '../../desktop/shared'] } },
  test: { globals: true, environment: 'node' },
});
