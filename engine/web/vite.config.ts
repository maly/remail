/// <reference types="vitest/config" />
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { mockApi } from './src/mocks/vitePlugin.ts';

// The CSP the engine server (WP6) sends, architecture doc §12. `vite preview` sends the same header so that a production
// build can be checked for CSP violations locally.
export const CSP = "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'";
const ENGINE = process.env.ENGINE_URL ?? 'http://127.0.0.1:3100';

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss(), ...(mode === 'mock' ? [mockApi()] : [])],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: { outDir: 'dist', emptyOutDir: true, modulePreload: { polyfill: false }, assetsInlineLimit: 0 },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // Without the mock the dev server forwards to the engine. Host and Origin are rewritten to the engine's own origin,
    // because the engine accepts only its loopback Host and an exact Origin on mutations.
    proxy: mode === 'mock' ? undefined : Object.fromEntries(['/api', '/auth'].map((p) => [p, {
      target: ENGINE,
      changeOrigin: true,
      configure: (proxy: { on(ev: 'proxyReq', fn: (req: { getHeader(n: string): unknown; setHeader(n: string, v: string): void }) => void): void }) => {
        proxy.on('proxyReq', (req) => { if (req.getHeader('origin')) req.setHeader('origin', ENGINE); });
      },
    }])),
  },
  preview: { host: '127.0.0.1', port: 4173, strictPort: true, headers: { 'Content-Security-Policy': CSP } },
  test: { environment: 'jsdom', include: ['src/**/*.test.{ts,tsx}'], restoreMocks: true },
}));
