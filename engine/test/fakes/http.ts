import { request, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { createServer } from 'node:net';

// Minimal HTTP client for API tests. node:http (not fetch), because the tests must set arbitrary Host and Origin
// headers. Never leaves 127.0.0.1.

export interface Reply { status: number; headers: IncomingHttpHeaders; text: string; json: any }

export interface CallOptions { headers?: Record<string, string | undefined>; body?: unknown; raw?: string }

export function call(port: number, method: string, path: string, o: CallOptions = {}): Promise<Reply> {
  const mutation = method !== 'GET' && method !== 'HEAD';
  const headers: Record<string, string> = {
    host: `localhost:${port}`,
    ...(mutation ? { origin: `http://localhost:${port}`, 'content-type': 'application/json' } : {}),
  };
  for (const [k, v] of Object.entries(o.headers ?? {})) {
    if (v === undefined) delete headers[k];
    else headers[k] = v;
  }
  const payload = o.raw ?? (o.body !== undefined ? JSON.stringify(o.body) : mutation ? '{}' : undefined);
  // Explicit length: node:http does not chunk DELETE bodies by default, browsers always send Content-Length.
  if (payload !== undefined && headers['content-length'] === undefined) headers['content-length'] = String(Buffer.byteLength(payload));
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers, setHost: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.end(payload);
    else req.end();
  });
}

export interface SseFrame { event: string | null; data: string | null; comment: string | null }

// Opens /api/events and collects parsed frames.
export function openSse(port: number, host = `localhost:${port}`): Promise<{
  res: IncomingMessage; frames: SseFrame[]; close(): void;
  waitFor(pred: (f: SseFrame) => boolean, ms?: number): Promise<SseFrame>;
}> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/events', headers: { host, accept: 'text/event-stream' }, setHost: false }, (res) => {
      const frames: SseFrame[] = [];
      const waiters: Array<{ pred: (f: SseFrame) => boolean; done(f: SseFrame): void }> = [];
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const f: SseFrame = { event: null, data: null, comment: null };
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) f.comment = line.slice(1).trim();
            else if (line.startsWith('event: ')) f.event = line.slice(7);
            else if (line.startsWith('data: ')) f.data = (f.data === null ? '' : `${f.data}\n`) + line.slice(6);
          }
          frames.push(f);
          for (const w of [...waiters]) {
            if (w.pred(f)) {
              waiters.splice(waiters.indexOf(w), 1);
              w.done(f);
            }
          }
        }
      });
      resolve({
        res,
        frames,
        close: () => { req.destroy(); res.destroy(); },
        waitFor(pred, ms = 3000) {
          const hit = frames.find(pred);
          if (hit) return Promise.resolve(hit);
          return new Promise((ok, fail) => {
            const timer = setTimeout(() => fail(new Error('SSE frame not received in time')), ms);
            waiters.push({ pred, done: (f) => { clearTimeout(timer); ok(f); } });
          });
        },
      });
    });
    req.on('error', reject);
    req.end();
  });
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

export const until = async (pred: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
};
