import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { techError } from '../../../src/util.js';
import { EngineError } from '../errors.ts';
import type { EventBus } from '../types.ts';
import { apiRouter, authRouter, type RouteDeps } from './routes.ts';
import { createSseHub, createStatusPublisher, type SseHub, type StatusPublisher } from './sse.ts';

// HTTP server of the engine (architecture §12): REST + SSE + the built web UI (engine/web/dist, SPA fallback).
// Protections:
//  - only a loopback Host header with the listening port (DNS rebinding); in Docker the server binds 0.0.0.0 but
//    compose publishes the port on 127.0.0.1 only; with ENGINE_LAN_HOSTS (user decision 2026-12-01) also the listed
//    LAN names with the port, and the server binds 0.0.0.0;
//  - every mutation needs an exact allowed Origin and Content-Type application/json; no CORS headers at all;
//  - strict CSP and related headers on every response; API responses are never cached;
//  - errors as `{ error, code }` with technical, content-free messages.

export const CSP = "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'";
export const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'] as const;
export const DEFAULT_WEB_DIR = resolve(import.meta.dirname, '../../web/dist');

export interface ApiOptions extends RouteDeps {
  events: EventBus;
  webDir?: string | null;                   // default engine/web/dist; null = no UI
  log?(line: string): void;                 // technical lines only
  heartbeatMs?: number;
  statusIntervalMs?: number;
  lanHosts?: readonly string[];             // ENGINE_LAN_HOSTS: accepted as Host/Origin next to the loopback names
}

export interface ApiServer {
  readonly app: express.Express;
  readonly hub: SseHub;
  readonly status: StatusPublisher;
  listen(port: number, host: string): Promise<number>;
  port(): number | null;
  close(): Promise<void>;
}

const SAFE_METHODS = new Set(['GET', 'HEAD']);

function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.set({
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  next();
}

const deny = (res: Response, status: number, error: string) => res.status(status).json({ error, code: 'bad_request' });

export function createApiServer(o: ApiOptions): ApiServer {
  const log = o.log ?? (() => {});
  const onError = (e: unknown) => log(`api: ${techError(e)}`);
  let boundPort: number | null = null;
  let server: Server | null = null;

  const hub = createSseHub({ events: o.events, status: () => o.queries.status(), heartbeatMs: o.heartbeatMs, onError });
  const status = createStatusPublisher({ events: o.events, queries: o.queries, intervalMs: o.statusIntervalMs, onError });

  const names = [...LOOPBACK_HOSTS, ...(o.lanHosts ?? [])];
  const allowedHosts = () => new Set(boundPort === null ? [] : names.map((h) => `${h}:${boundPort}`));

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(securityHeaders);

  // DNS rebinding: only our own loopback origin may talk to the server.
  app.use((req, res, next) => {
    if (!allowedHosts().has(String(req.headers.host ?? ''))) {
      deny(res, 403, 'forbidden host');
      return;
    }
    next();
  });

  // Mutations: exact Origin (the browser always sends it on POST) and JSON, so no other site can trigger them.
  app.use((req, res, next) => {
    if (SAFE_METHODS.has(req.method)) {
      next();
      return;
    }
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || !allowedHosts().has(origin.replace(/^http:\/\//, '')) || !origin.startsWith('http://')) {
      deny(res, 403, 'forbidden origin');
      return;
    }
    if (!req.is('application/json')) {
      deny(res, 415, 'application/json required');
      return;
    }
    next();
  });

  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '64kb', strict: true, type: 'application/json' }));

  const deps: RouteDeps = { ...o, onStateChanged: () => { status.check(); o.onStateChanged?.(); } };
  app.use('/api', apiRouter(deps, hub));
  app.use('/auth', authRouter(deps));

  // ── static UI with SPA fallback ──
  const webDir = o.webDir === undefined ? DEFAULT_WEB_DIR : o.webDir;
  const index = webDir ? join(webDir, 'index.html') : null;
  if (webDir) {
    app.use(express.static(webDir, {
      index: false,
      dotfiles: 'ignore',
      redirect: false,
      setHeaders(res, path) {
        // Vite assets carry a content hash; index.html must always be revalidated.
        res.set('Cache-Control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    }));
  }
  app.use((req, res, next) => {
    if (!SAFE_METHODS.has(req.method)) {
      next();
      return;
    }
    // Paths that look like files (/x.js) are real 404s, everything else is a client route of the SPA.
    if (/\.[A-Za-z0-9]+$/.test(req.path)) {
      res.status(404).type('text').send('Not found');
      return;
    }
    if (!index || !existsSync(index)) {
      res.status(503).type('text').send('Webové UI není sestavené: npm --prefix engine/web run build');
      return;
    }
    res.set('Cache-Control', 'no-cache');
    res.sendFile(index);
  });

  app.use((req, res) => { res.status(404).json({ error: 'not found', code: 'not_found' }); });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (err instanceof EngineError) {
      res.status(err.http).json({ error: err.message, code: err.code });
      return;
    }
    const type = (err as { type?: unknown } | null)?.type;
    if (type === 'entity.parse.failed') {
      deny(res, 400, 'invalid JSON');
      return;
    }
    if (type === 'entity.too.large') {
      deny(res, 413, 'request too large');
      return;
    }
    const st = (err as { status?: unknown } | null)?.status;
    if (typeof st === 'number' && st >= 400 && st < 500) {
      deny(res, st, 'bad request');
      return;
    }
    onError(err);
    res.status(500).json({ error: 'internal error', code: 'internal' });
  });

  return {
    app,
    hub,
    status,
    listen(port, host) {
      return new Promise((resolvePort, reject) => {
        const s = createServer(app);
        s.once('error', reject);
        s.listen(port, host, () => {
          s.off('error', reject);
          server = s;
          boundPort = (s.address() as AddressInfo).port;
          resolvePort(boundPort);
        });
      });
    },
    port: () => boundPort,
    close() {
      status.stop();
      hub.close();
      const s = server;
      server = null;
      if (!s) return Promise.resolve();
      return new Promise((done) => {
        s.close(() => done());
        s.closeAllConnections();
      });
    },
  };
}
