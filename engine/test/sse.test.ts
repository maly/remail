import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiServer } from '../src/api/server.ts';
import { sseFrame } from '../src/api/sse.ts';
import { createBootstrapService } from '../src/bootstrap/bootstrap.ts';
import type { ServerEvent } from '../src/types.ts';
import { call, openSse, type SseFrame } from './fakes/http.ts';
import { defer } from './fakes/tmp.ts';
import { A, B, at, edition, item, testEngine, type Env } from './harness.ts';

// SSE (architecture §12, §15.3 WP6): named events with small payloads and never message text or codes; `status` is
// emitted by the API layer whenever the status changed; every (re)connect starts with the current status, so the
// client state is always recoverable.

type T = Parameters<typeof testEngine>[0];

const SECRET_SUBJECT = 'Přísně tajný předmět QX7';
const SECRET_BODY = 'Tělo zprávy s obsahem ZW9 a kódem 553311';

async function serve(t: T, env: Env, o: { heartbeatMs?: number; statusIntervalMs?: number } = {}) {
  const bootstrap = createBootstrapService({ db: env.s.db, sync: env.s.sync, clock: env.clock, artifacts: env.s.artifacts,
    accounts: () => env.gmail.accounts() });
  const api = createApiServer({ queries: env.s.queries, builds: env.s.builds, feedback: env.s.feedback, saved: env.s.saved, bootstrap, diag: env.s.diag,
    events: env.s.events, oauth: null, webDir: null, heartbeatMs: o.heartbeatMs, statusIntervalMs: o.statusIntervalMs ?? 60_000 });
  const port = await api.listen(0, '127.0.0.1');
  defer(t, () => { void api.close(); });
  return { api, port };
}

const json = (f: SseFrame) => JSON.parse(f.data ?? 'null');

test('stream: retry + current status first; ad hoc edition → build, edition_published, status; no message text', async (t) => {
  const env = testEngine(t);
  const { api, port } = await serve(t, env);
  env.deliver(A, { id: 'm1', internalDate: at('2026-11-26T07:00:00Z'), subject: SECRET_SUBJECT, body: SECRET_BODY });
  await env.s.sync.syncAll();

  const sse = await openSse(port);
  defer(t, () => sse.close());
  assert.equal(sse.res.statusCode, 200);
  assert.match(String(sse.res.headers['content-type']), /^text\/event-stream/);
  assert.equal(sse.res.headers['cache-control'], 'no-store');
  const first = await sse.waitFor((f) => f.event === 'status');
  assert.equal(json(first).pending, 1);
  assert.equal(api.hub.clients(), 1);

  env.or.push({ content: edition({ dalsi: [item('Zpráva', ['#1'])] }) });
  const r = await call(port, 'POST', '/api/editions');
  assert.equal(r.status, 202);
  await env.s.builds.whenIdle();
  const published = await sse.waitFor((f) => f.event === 'edition_published');
  assert.deepEqual(json(published), { id: r.json.buildId, publishedAt: env.clock.now() });
  const settled = await sse.waitFor((f) => f.event === 'status' && json(f).pending === 0 && json(f).activeBuild === null);
  assert.equal(json(settled).bootstrap, 'resolved');
  assert.ok(sse.frames.some((f) => f.event === 'build' && json(f).status === 'building'));
  assert.ok(sse.frames.some((f) => f.event === 'build' && json(f).status === 'published'));

  const all = sse.frames.map((f) => `${f.event}|${f.data}|${f.comment}`).join('\n');
  for (const s of ['QX7', 'ZW9', '553311', 'Přísně']) assert.ok(!all.includes(s), `SSE leaks ${s}`);
  // Only named events: the client parses `event: <type>` + data = payload.
  assert.ok(sse.frames.filter((f) => f.data !== null).every((f) => f.event !== null));
});

test('reconnect: a new connection starts with the current status (state changed while disconnected)', async (t) => {
  const env = testEngine(t);
  const { api, port } = await serve(t, env);
  const s1 = await openSse(port);
  assert.equal(json(await s1.waitFor((f) => f.event === 'status')).pending, 0);
  s1.close();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(api.hub.clients(), 0, 'closed streams are released');

  env.deliver(A, { id: 'm1', internalDate: at('2026-11-26T07:00:00Z'), subject: 'a', body: 'b' });
  env.deliver(B, { id: 'm2', internalDate: at('2026-11-26T07:10:00Z'), subject: 'c', body: 'd' });
  await env.s.sync.syncAll();

  const s2 = await openSse(port);
  defer(t, () => s2.close());
  const st = json(await s2.waitFor((f) => f.event === 'status'));
  assert.equal(st.pending, 2);
  assert.deepEqual(st.accounts.map((a: { account: string; status: string }) => [a.account, a.status]), [[A, 'ok'], [B, 'ok']]);
  // REST gives the same state (the client reloads it after reconnect).
  assert.equal((await call(port, 'GET', '/api/status')).json.pending, 2);
});

test('status is pushed after a sync without any build (interval check, only on change)', async (t) => {
  const env = testEngine(t);
  const { api, port } = await serve(t, env);
  const sse = await openSse(port);
  defer(t, () => sse.close());
  await sse.waitFor((f) => f.event === 'status');
  api.status.check();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sse.frames.filter((f) => f.event === 'status').length, 1, 'unchanged status is not re-sent');
  env.deliver(A, { id: 'm1', internalDate: at('2026-11-26T07:00:00Z'), subject: 'a', body: 'b' });
  await env.s.sync.syncAll();
  api.status.check();
  assert.equal(json(await sse.waitFor((f) => f.event === 'status' && json(f).pending === 1)).pending, 1);
});

test('heartbeat comments keep the stream alive; foreign Host cannot subscribe', async (t) => {
  const env = testEngine(t);
  const { port } = await serve(t, env, { heartbeatMs: 30 });
  const sse = await openSse(port);
  defer(t, () => sse.close());
  await sse.waitFor((f) => f.comment === 'ping', 2000);
  const evil = await openSse(port, `evil.example:${port}`);
  defer(t, () => evil.close());
  assert.equal(evil.res.statusCode, 403);
});

test('payload allow-list: extra fields on the bus never reach the client', () => {
  const e = { type: 'build', data: { id: 3, status: 'failed', phase: 'editor', failReason: 'timeout', subject: 'Tajné' } } as unknown as ServerEvent;
  assert.equal(sseFrame(e), 'event: build\ndata: {"id":3,"status":"failed","phase":"editor","failReason":"timeout"}\n\n');
  const a = { type: 'auth_message', data: { account: A, gmailId: 'x', receivedAt: 1, codes: ['123456'] } } as unknown as ServerEvent;
  assert.ok(!sseFrame(a)!.includes('123456'));
  assert.equal(sseFrame({ type: 'nope', data: {} } as unknown as ServerEvent), null);
});
