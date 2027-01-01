import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

const SERVER = path.join(import.meta.dirname, '..');
const DIST = path.join(SERVER, 'dist'); // made by `npm run build`
const PLACEHOLDER = '__CSP_NONCE__';

const TILES = ' https://tile.openstreetmap.org';

/** Without a nonce, no inline styles are allowed. Material UI adds its styles while running, so the page gets a nonce for them. */
export const csp = (nonce, map) => `default-src 'self'; style-src 'self'${nonce ? ` 'nonce-${nonce}'` : ''}; img-src 'self' blob: data:${map ? TILES : ''}; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;

/**
 * Serves the built web UI and the dictionaries. `map` tells whether the page may load the map of OpenStreetMap. `anyMap` is the same for the addresses
 * of organizations, which are all served by the main one: the page must not show whether there is such an organization, so it cannot depend on it.
 */
export function webui(map, anyMap) {
  const router = express.Router();
  const file = path.join(DIST, 'index.html');
  const page = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const show = (allowed) => (req, res) => {
    if (!page) return res.status(503).type('text').send('The web UI has not been built yet. Run "npm run build" in the folder "server" and restart.');
    const nonce = crypto.randomBytes(16).toString('base64');
    res.set({ 'Content-Security-Policy': csp(nonce, allowed()), 'Cache-Control': 'no-store' }).type('html').send(page.replaceAll(PLACEHOLDER, nonce));
  };
  router.get(['/', '/index.html'], show(map));
  if (anyMap) router.get('/o/:name', show(anyMap));
  // The names of these files contain a hash of their contents.
  router.use('/assets', express.static(path.join(DIST, 'assets'), { immutable: true, maxAge: '1y' }));
  router.use(express.static(path.join(SERVER, 'public')));
  return router;
}
