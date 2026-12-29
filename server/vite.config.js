import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/** Address of a running Tablora server for `npm run dev`; its own certificate is not trusted by Node. */
const target = process.env.TABLORA_URL || 'https://localhost:8443';
const proxy = { target, secure: false };

export default defineConfig({
  root: 'web',
  publicDir: false, // public/ holds the dictionaries, which the server uses as well
  plugins: [react()],
  // The server replaces this placeholder on every request, see src/webui.js.
  html: { cspNonce: '__CSP_NONCE__' },
  build: { outDir: '../dist', emptyOutDir: true, assetsInlineLimit: 0, chunkSizeWarningLimit: 1400 },
  server: {
    proxy: {
      // The server only accepts websockets from its own origin.
      '/api/ws': { ...proxy, ws: true, changeOrigin: true, rewriteWsOrigin: true },
      '/api': proxy,
      '/i18n': proxy,
    },
  },
});
