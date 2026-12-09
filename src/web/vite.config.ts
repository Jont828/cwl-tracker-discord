/**
 * Dashboard build (GitHub Pages). Root is src/web; public/ (incl. the generated data/) is copied as-is.
 *   npm run web:dev | web:build | web:preview
 */
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root,
  // Relative asset URLs: the site works from any sub-path (https://<user>.github.io/<repo>/).
  base: './',
  publicDir: fileURLToPath(new URL('./public', import.meta.url)),
  plugins: [react()],
  build: {
    outDir: '../../dist/web',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    // Generated JSON in public/data is copied, never inlined.
    assetsInlineLimit: 0,
  },
  server: { port: 5173 },
  preview: { port: 4173 },
});
