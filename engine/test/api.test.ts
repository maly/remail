import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiServer, CSP, DEFAULT_WEB_DIR } from '../src/api/server.ts';
import type { OAuthPort } from '../src/api/routes.ts';
import { sha256 } from '../src/artifacts.ts';
import { createBootstrapService } from '../src/bootstrap/bootstrap.ts';
import { composeEngine } from '../src/compose.ts';
import { loadConfig } from '../src/config.ts';
import type { EditionQueries } from '../src/types.ts';
import { call, freePort } from './fakes/http.ts';
import { defer, tempDir } from './fakes/tmp.ts';
import { A, B, at, edition, item, testEngine, type Env, type EnvOptions } from './harness.ts';

// REST API (architecture §12, §15.3 WP6): Express on an ephemeral port over the real WP1–WP5 services (harness) with
// fake Gmail, OpenRouter, Jev and clock. Host/Origin/JSON guards, CSP, static UI with SPA fallback, every route incl.
// 202/409/410/400/404 and the error shape `{ error, code }`.

type T = Parameters<typeof testEngine>[0];

interface ServeOptions { webDir?: string | null; oauth?: OAuthPort | null; onAccountConnected?(a: string): void;
  queries?: EditionQueries; log?(l: string): void; sync?: { runNow(): Promise<void> }; lanHosts?: string[] }

async function serve(t: T, env: Env, o: ServeOptions = {}) {
  const bootstrap = createBootstrapService({
    db: env.s.db, sync: env.s.sync, clock: env.clock, artifacts: env.s.artifacts, accounts: () => env.gmail.accounts(),
  });
  const api = createApiServer({
    queries: (o.queries ?? env.s.queries) as typeof env.s.queries, builds: env.s.builds, feedback: env.s.feedback, saved: env.s.saved, bootstrap,
    links: env.s.links, unsubscribe: env.s.unsubscribe, diag: env.s.diag, events: env.s.events, oauth: o.oauth ?? null, onAccountConnected: o.onAccountConnected, sync: o.sync,
    webDir: o.webDir === undefined ? null : o.webDir, statusIntervalMs: 60_000, log: o.log, lanHosts: o.lanHosts,
  });
  const port = await api.listen(0, '127.0.0.1');
  defer(t, () => { void api.close(); });
  return { api, port, bootstrap, get: (p: string, h?: Record<string, string | undefined>) => call(port, 'GET', p, { headers: h }),
    post: (p: string, body?: unknown, h?: Record<string, string | undefined>) => call(port, 'POST', p, { body, headers: h }) };
}

async function withEnv(t: T, o: EnvOptions = {}) {
  return testEngine(t, o);
}

async function publishOne(env: Env, srv: Awaited<ReturnType<typeof serve>>) {
  env.deliver(A, { id: 'm1', internalDate: at('2026-11-26T07:00:00Z'), subject: 'Schůzka ve čtvrtek', body: 'Potvrďte prosím účast https://example.org/rsvp' });
  env.deliver(B, { id: 'm2', internalDate: at('2026-11-26T07:30:00Z'), subject: 'Faktura', body: 'Faktura za listopad je v příloze.' });
  await env.s.sync.syncAll();
  env.or.push({ content: edition({ potrebuje: [item('Potvrdit účast', ['#1'], { links: [{ label: 'Odpovědět', ref: '[URL1]' }] })],
    dalsi: [item('Faktura za listopad', ['#2'])] }) });
  const r = await srv.post('/api/editions');
  assert.equal(r.status, 202, r.text);
  await env.s.builds.whenIdle();
  return r.json.buildId as number;
}

test('Host header: only loopback names with the listening port', async (t) => {
  const env = await withEnv(t);
  const srv = await serve(t, env);
  for (const host of [`localhost:${srv.port}`, `127.0.0.1:${srv.port}`, `[::1]:${srv.port}`]) {
    assert.equal((await srv.get('/api/status', { host })).status, 200, host);
  }
  for (const host of ['evil.example', `evil.example:${srv.port}`, 'localhost', `localhost:${srv.port + 1}`, `remail.localhost:${srv.port}`]) {
    const r = await srv.get('/api/status', { host });
    assert.equal(r.status, 403, host);
    assert.deepEqual(r.json, { error: 'forbidden host', code: 'bad_request' });
    assert.equal(r.headers['content-security-policy'], CSP, 'CSP also on refusals');
  }
});

test('LAN hosts: listed names are accepted as Host and Origin with the port, nothing else is', async (t) => {
  const env = await withEnv(t);
  const srv = await serve(t, env, { lanHosts: ['192.168.1.250'] });
  const lan = `192.168.1.250:${srv.port}`;
  assert.equal((await srv.get('/api/status', { host: lan })).status, 200);
  assert.equal((await srv.get('/api/status', { host: `localhost:${srv.port}` })).status, 200, 'loopback stays allowed');
  for (const host of ['192.168.1.250', `192.168.1.251:${srv.port}`, `192.168.1.250:${srv.port + 1}`]) {
    assert.equal((await srv.get('/api/status', { host })).status, 403, host);
  }
  // Mutations: the exact LAN origin passes the guard (the route then answers on its own), a foreign one does not.
  const ok = await srv.post('/api/no-such-route', {}, { host: lan, origin: `http://${lan}` });
  assert.equal(ok.status, 404, ok.text);
  for (const origin of [`http://192.168.1.251:${srv.port}`, `https://${lan}`, 'http://192.168.1.250']) {
    const r = await srv.post('/api/no-such-route', {}, { host: lan, origin });
    assert.equal(r.status, 403, origin);
    assert.deepEqual(r.json, { error: 'forbidden origin', code: 'bad_request' });
  }
  // Without the option the LAN address is a foreign host.
  const plain = await serve(t, env);
  assert.equal((await plain.get('/api/status', { host: `192.168.1.250:${plain.port}` })).status, 403);
});

test('security headers: strict CSP, nosniff, no CORS, API never cached', async (t) => {
  const env = await withEnv(t);
  const srv = await serve(t, env);
  const r = await srv.get('/api/status', { origin: 'http://evil.example' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-security-policy'], "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['x-frame-options'], 'DENY');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['access-control-allow-origin'], undefined);
  assert.equal(r.headers['x-powered-by'], undefined);
});

test('mutations need the exact loopback Origin and application/json', async (t) => {
  const env = await withEnv(t);
  const srv = await serve(t, env);
  const forbidden = [
    { origin: undefined }, { origin: 'http://evil.example' }, { origin: `https://localhost:${srv.port}` },
    { origin: `http://localhost:${srv.port + 1}` }, { origin: 'null' },
  ];
  for (const h of forbidden) {
    const r = await srv.post('/api/editions', {}, h);
    assert.equal(r.status, 403, JSON.stringify(h));
    assert.equal(r.json.code, 'bad_request');
  }
  const plain = await call(srv.port, 'POST', '/api/editions', { raw: '{}', headers: { 'content-type': 'text/plain' } });
  assert.equal(plain.status, 415);
  const form = await call(srv.port, 'POST', '/api/feedback', { raw: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(form.status, 415);
  const broken = await call(srv.port, 'POST', '/api/feedback', { raw: '{"editionId":' });
  assert.deepEqual([broken.status, broken.json], [400, { error: 'invalid JSON', code: 'bad_request' }]);
  assert.equal(env.s.db.get<{ n: number }>('SELECT count(*) AS n FROM builds')!.n, 0, 'no refused mutation started a build');
  // The accepted origin may be any loopback name of this server.
  const ok = await srv.post('/api/editions', {}, { origin: `http://127.0.0.1:${srv.port}` });
  assert.equal(ok.status, 202);
  await env.s.builds.whenIdle();
  assert.equal(env.build(ok.json.buildId).status, 'empty');
});

test('editions: 202, list, view, sources, source detail, feedback; 404 and 410 with { error, code }', async (t) => {
  const env = await withEnv(t);
  const srv = await serve(t, env);
  const id = await publishOne(env, srv);
  assert.equal(env.build(id).status, 'published', String(env.build(id).fail_detail));

  const list = await srv.get('/api/editions');
  assert.deepEqual(list.json.map((e: { id: number; messageCount: number; label: string }) => [e.id, e.messageCount, e.label]), [[id, 2, 'mimořádné']]);
  const view = await srv.get(`/api/editions/${id}`);
  assert.deepEqual(view.json.sections.map((s: { key: string }) => s.key), ['stalo_se', 'potrebuje', 'zajimave', 'dalsi']);
  assert.equal(view.json.sections[1].items[0].links[0].href, 'https://example.org/rsvp');
  const rows = await srv.get(`/api/editions/${id}/sources`);
  assert.deepEqual(rows.json.map((r: { ref: string; citedBy: string[] }) => [r.ref, r.citedBy]), [['#1', ['potrebuje.0']], ['#2', ['dalsi.0']]]);
  const src = await srv.get(`/api/editions/${id}/sources/${encodeURIComponent('#1')}`);
  assert.equal(src.status, 200);
  assert.equal(src.json.range, null);
  assert.equal(src.json.gmailUrl, 'https://mail.google.com/mail/?authuser=a%40example.test#all/m1');
  assert.equal((await srv.get(`/api/editions/${id}/sources/${encodeURIComponent('#9')}`)).json.code, 'not_found');

  const fb = await srv.post('/api/feedback', { editionId: id, type: 'underrated', itemId: 'dalsi.0', comment: 'Faktura je důležitá.' });
  assert.equal(fb.status, 201, fb.text);
  assert.ok(Number.isInteger(fb.json.id));
  const miss = await srv.post('/api/feedback', { editionId: id, type: 'missing', sourceRef: '#2' });
  assert.equal(miss.status, 201, miss.text);
  for (const bad of [
    { editionId: id, type: 'missing', itemId: 'dalsi.0' }, { editionId: id, type: 'overrated', itemId: 'nope.0' },
    { editionId: id, type: 'liked', itemId: 'dalsi.0' }, { editionId: 999, type: 'missing', sourceRef: '#1' }, [1, 2],
    { editionId: id, type: 'overrated', itemId: 'dalsi.0', comment: 5 },
  ]) {
    const r = await srv.post('/api/feedback', bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.json.code, 'bad_request');
    assert.equal(typeof r.json.error, 'string');
  }
  const fbl = await srv.get(`/api/editions/${id}/feedback`);
  assert.deepEqual(fbl.json.map((f: { type: string }) => f.type), ['underrated', 'missing']);

  for (const p of ['/api/editions/999', '/api/editions/abc', '/api/editions/0', `/api/editions/${id}x`, '/api/nope', '/api/editions/999/sources']) {
    const r = await srv.get(p);
    assert.deepEqual([r.status, r.json?.code], [404, 'not_found'], p);
  }
  env.clock.advance(72 * 3_600_000);
  for (const p of [`/api/editions/${id}`, `/api/editions/${id}/sources`, `/api/editions/${id}/feedback`]) {
    const r = await srv.get(p);
    assert.deepEqual([r.status, r.json.code], [410, 'expired'], p);
  }
  assert.deepEqual((await srv.get('/api/editions')).json, []);
  assert.deepEqual(env.pending(), [], 'expiry does not touch the delta');
});

test('source detail range follows the UI contract (prepared body, links count as their [URLn] token)', async (t) => {
  const env = await withEnv(t);
  const srv = await serve(t, env);
  const links = Array.from({ length: 9 }, (_, i) => `https://example.com/p/${i + 1}`).join('\n');
  env.deliver(A, { id: 'many', internalDate: at('2026-11-26T05:00:00Z'), subject: 'Seznam odkazů', body: `Odkazy:\n${links}` });
  env.deliver(B, { id: 'news', internalDate: at('2026-11-26T06:00:00Z'), subject: 'Zpravodaj listopad',
    body: 'ÚVODNÍK\nTento měsíc o bezpečnosti sítí https://example.org/uvod\n\nKRÁTCE\nNový standard zásuvek https://example.org/standard\n\nAKCE\nWebinář o zálohování https://example.org/webinar' });
  await env.s.sync.syncAll();
  for (const m of env.s.db.all<{ seq: number; gmail_id: string }>('SELECT seq, gmail_id FROM messages ORDER BY seq')) {
    const call0 = env.s.db.run(`INSERT INTO model_calls (kind, provider, model, endpoint, config_sha256, status, boot_id, started_at, message_seq)
      VALUES ('jev', 'typesafe', 'jev-1.14.0', 'x', 'c', 'ok', 'b', 0, ?)`, m.seq).lastInsertRowid;
    const news = m.gmail_id === 'news';
    env.s.db.run(`INSERT INTO jev_results (message_seq, call_id, status, jev_input_version, message_type, multiple_topics, answers_json, created_at)
      VALUES (?, ?, 'ok', 2, ?, ?, '{}', 0)`, m.seq, call0, news ? 'Newsletter' : 'Osobní', news ? 'Ano' : 'Ne');
  }
  env.or.push({ content: JSON.stringify({ cuts: [3, 5] }) });
  await env.s.segWorker.runOnce();
  env.or.push({ content: edition({ stalo_se: [item('Nový standard', ['#2.2'], { links: [{ label: 'Standard', ref: '[URL11]' }] })] }) });
  const id = (await srv.post('/api/editions')).json.buildId as number;
  await env.s.builds.whenIdle();
  assert.equal(env.build(id).status, 'published', String(env.build(id).fail_detail));

  const d = (await srv.get(`/api/editions/${id}/sources/${encodeURIComponent('#2.2')}`)).json;
  // engine/web/src/lib/segments.ts: segLength(link) = ref.length + 2, i.e. the global token "[URLn]".
  const text = d.body.map((s: { t: string; v?: string; ref?: string }) => (s.t === 'text' ? s.v : `[${s.ref}]`)).join('');
  const prepared = JSON.parse(readFileSync(join(env.dir, 'artifacts', 'builds', String(id), 'prepared.json'), 'utf8'))['2'].body as string;
  assert.equal(text, prepared, 'segments rebuild prepared.json body exactly');
  assert.equal(text.slice(d.range.start, d.range.end), 'KRÁTCE\nNový standard zásuvek [URL11]\n\n');
  assert.equal(d.k, 2);
});

test('POST /api/editions: 409 busy while a build runs, 409 bootstrap_unresolved before activation', async (t) => {
  const env = await withEnv(t);
  const srv = await serve(t, env);
  env.deliver(A, { id: 'm1', internalDate: at('2026-11-26T07:00:00Z'), subject: 'Ahoj', body: 'Text.' });
  await env.s.sync.syncAll();
  env.or.push({ hang: true });
  const first = await srv.post('/api/editions');
  assert.equal(first.status, 202);
  const second = await srv.post('/api/editions');
  assert.deepEqual([second.status, second.json.code, second.json.buildId], [409, 'busy', first.json.buildId]);
  const st = (await srv.get('/api/status')).json;
  assert.equal(st.activeBuild.id, first.json.buildId);
  env.clock.advance(601_000);
  await env.s.builds.whenIdle();
  assert.equal(env.build(first.json.buildId).fail_reason, 'timeout');

  const env2 = await withEnv(t, { resolved: false });
  const srv2 = await serve(t, env2);
  const r = await srv2.post('/api/editions');
  assert.deepEqual([r.status, r.json.code], [409, 'bootstrap_unresolved']);
});

test('bootstrap through the API: status, scan, stale report → 409, boundary → resolved', async (t) => {
  const env = await withEnv(t, { resolved: false });
  const srv = await serve(t, env);
  const fixtureDir = fileURLToPath(new URL('./fixtures/t20/', import.meta.url));
  const expected = Object.fromEntries(['K3', 'K4', 'K5'].map((k) => [k, sha256(readFileSync(join(fixtureDir, k, 'corpus.json')))]));
  assert.equal((await srv.get('/api/bootstrap')).json.status, 'none');
  srv.bootstrap.importT20(fixtureDir, expected);
  assert.equal((await srv.get('/api/bootstrap')).json.status, 'imported');
  env.deliver(A, { id: 'late', internalDate: at('2026-11-25T10:00:00Z'), subject: 'Po T20', body: 'x' });

  const early = await srv.post('/api/bootstrap/boundary', { boundary: '2026-11-19T06:00:00Z', reportSha256: 'x' });
  assert.deepEqual([early.status, early.json.code], [400, 'bad_request']);
  const scan = await srv.post('/api/bootstrap/scan');
  assert.equal(scan.status, 200, scan.text);
  assert.equal(scan.json.status, 'scanned');
  assert.match(scan.json.reportSha256, /^[0-9a-f]{64}$/);
  assert.equal((await srv.get('/api/status')).json.bootstrap, 'scanned');

  const stale = await srv.post('/api/bootstrap/boundary', { boundary: '2026-11-19T06:00:00Z', reportSha256: '0'.repeat(64) });
  assert.deepEqual([stale.status, stale.json.code], [409, 'stale_report']);
  const badTime = await srv.post('/api/bootstrap/boundary', { boundary: 'zítra', reportSha256: scan.json.reportSha256 });
  assert.deepEqual([badTime.status, badTime.json.code], [400, 'bad_request']);
  const ok = await srv.post('/api/bootstrap/boundary', { boundary: Date.parse('2026-11-26T06:00:00Z'), reportSha256: scan.json.reportSha256 });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.status, 'resolved');
  assert.equal(env.states()[`${A}/late`], 'historical');
  const again = await srv.post('/api/bootstrap/boundary', { boundary: Date.parse('2026-11-26T06:00:00Z'), reportSha256: scan.json.reportSha256 });
  assert.deepEqual([again.status, again.json.code], [409, 'conflict']);
});

test('authentication messages: list without codes, detail with codes and no-store', async (t) => {
  const env = await withEnv(t);
  const srv = await serve(t, env);
  env.deliver(A, { id: 'otp', internalDate: at('2026-11-26T07:50:00Z'), subject: 'Váš ověřovací kód 482913',
    body: 'Váš ověřovací kód je 482913.\nPřihlásit: https://banka.example.com/login?token=Zx81Kq' });
  await env.s.sync.syncAll();
  env.jev.push({ choices: { message_type: 'Autentizace' } });
  await env.s.jevWorker.runOnce();
  const list = await srv.get('/api/auth-messages');
  assert.equal(list.json.length, 1);
  assert.ok(!list.text.includes('482913'));
  const d = await srv.get(`/api/auth-messages/${encodeURIComponent(A)}/otp`);
  assert.equal(d.status, 200);
  assert.ok(d.json.codes.includes('482913'));
  assert.match(String(d.headers['cache-control']), /no-store/);
  const nf = await srv.get(`/api/auth-messages/${encodeURIComponent(B)}/otp`);
  assert.deepEqual([nf.status, nf.json.code], [404, 'not_found']);
});

test('diagnostics: loopback only, builds/calls/costs, replay over POST', async (t) => {
  const env = await withEnv(t);
  const srv = await serve(t, env);
  const id = await publishOne(env, srv);
  assert.equal((await srv.get('/api/diag/costs', { host: `evil.example:${srv.port}` })).status, 403);
  const costs = await srv.get('/api/diag/costs');
  assert.ok(costs.json.some((c: { kind: string; calls: number }) => c.kind === 'editor' && c.calls === 1));
  assert.equal((await srv.get('/api/diag/builds')).json[0].id, id);
  assert.equal((await srv.get(`/api/diag/builds/${id}`)).json.status, 'published');
  assert.ok((await srv.get('/api/diag/calls?limit=5')).json.length >= 1);
  assert.equal((await srv.get('/api/diag/calls?limit=x')).status, 400);
  assert.equal((await srv.get('/api/diag/builds/999')).status, 404);
  const rp = await srv.post(`/api/diag/builds/${id}/replay`);
  assert.equal(rp.json.identical, true);
  const rr = await srv.post(`/api/diag/builds/${id}/rerun`, { temperature: 1 });
  assert.deepEqual([rr.status, rr.json.code], [400, 'bad_request']);
  const rb = await srv.post(`/api/diag/builds/${id}/rebuild`, { model: 'x' });
  assert.deepEqual([rb.status, rb.json.code], [400, 'bad_request']);
  assert.equal((await srv.post('/api/diag/builds/999/rebuild')).status, 404);
  assert.equal((await srv.post(`/api/diag/builds/${id}/rebuild`, {}, { origin: 'http://evil.example' })).status, 403);
});

test('OAuth routes: redirect to Google, callback connects and redirects home, failures are technical', async (t) => {
  const env = await withEnv(t);
  const connected: string[] = [];
  const oauth: OAuthPort = {
    configured: true,
    authUrl: (hint) => `https://accounts.google.com/o/oauth2/v2/auth?state=s1${hint ? `&login_hint=${hint}` : ''}`,
    handleCallback: async (q) => {
      if (q.state !== 's1' || !q.code) throw new Error('Invalid or expired OAuth state');
      return 'c@example.test';
    },
  };
  const srv = await serve(t, env, { oauth, onAccountConnected: (a) => connected.push(a) });
  const go = await srv.get('/auth/google?hint=a%40example.test');
  assert.equal(go.status, 302);
  assert.equal(go.headers.location, 'https://accounts.google.com/o/oauth2/v2/auth?state=s1&login_hint=a@example.test');
  const cb = await srv.get('/auth/google/callback?state=s1&code=abc');
  assert.deepEqual([cb.status, cb.headers.location], [303, '/']);
  assert.deepEqual(connected, ['c@example.test']);
  const bad = await srv.get('/auth/google/callback?state=zz&code=abc');
  assert.equal(bad.status, 400);
  assert.match(bad.text, /Invalid or expired OAuth state/);
  const none = await serve(t, env, { oauth: null });
  assert.equal((await none.get('/auth/google')).status, 500);
});

test('unexpected errors: 500 { error, code: internal } without details, logged technically', async (t) => {
  const env = await withEnv(t);
  const lines: string[] = [];
  const queries = { ...env.s.queries, list: () => { throw new Error('Tajný předmět zprávy'); } };
  const srv = await serve(t, env, { queries, log: (l) => lines.push(l) });
  const r = await srv.get('/api/editions');
  assert.deepEqual([r.status, r.json], [500, { error: 'internal error', code: 'internal' }]);
  assert.ok(lines.length === 1 && !lines.join('').includes('Tajný'), lines.join('\n'));
});

test('static UI: files, SPA fallback, real 404 for missing files, 503 without a build', async (t) => {
  const env = await withEnv(t);
  const web = tempDir(t);
  mkdirSync(join(web, 'assets'));
  writeFileSync(join(web, 'index.html'), '<!doctype html><div id="root"></div><script type="module" src="/assets/app-1a2b.js"></script>');
  writeFileSync(join(web, 'assets', 'app-1a2b.js'), 'console.log(1)');
  writeFileSync(join(web, '.secret'), 'x');
  const srv = await serve(t, env, { webDir: web });
  const root = await srv.get('/');
  assert.equal(root.status, 200);
  assert.match(String(root.headers['content-type']), /text\/html/);
  assert.equal(root.headers['content-security-policy'], CSP);
  assert.equal(root.headers['cache-control'], 'no-cache');
  const spa = await srv.get('/vydani/12?x=1');
  assert.deepEqual([spa.status, spa.text], [200, root.text]);
  const js = await srv.get('/assets/app-1a2b.js');
  assert.equal(js.status, 200);
  assert.match(String(js.headers['content-type']), /javascript/);
  assert.match(String(js.headers['cache-control']), /immutable/);
  assert.equal((await srv.get('/assets/missing.js')).status, 404);
  assert.equal((await srv.get('/.secret')).status, 404);
  const api404 = await srv.get('/api/unknown');
  assert.deepEqual([api404.status, api404.json.code], [404, 'not_found']);
  const post = await srv.post('/vydani/12');
  assert.equal(post.status, 404);

  const bare = await serve(t, env, { webDir: null });
  assert.equal((await bare.get('/')).status, 503);
});

test('the built web UI (engine/web/dist) is served with all its assets', { skip: !existsSync(join(DEFAULT_WEB_DIR, 'index.html')) }, async (t) => {
  const env = await withEnv(t);
  const srv = await serve(t, env, { webDir: DEFAULT_WEB_DIR });
  const html = (await srv.get('/')).text;
  assert.doesNotMatch(html, /<script>(?!<\/script>)|<style>|style="/, 'no inline script or style (CSP)');
  const refs = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length > 0);
  for (const ref of refs) assert.equal((await srv.get(ref)).status, 200, ref);
});

test('composition root boots offline without tokens: recovery, scheduler, API, UI; stops cleanly', async (t) => {
  const dir = tempDir(t);
  const web = join(dir, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>ReMail</title>');
  const port = await freePort();
  const config = loadConfig({ ENGINE_DATA_DIR: join(dir, 'data'), ENGINE_PORT: String(port) }, dir);
  const lines: string[] = [];
  const engine = await composeEngine(config, { webDir: web, log: (l) => lines.push(l) });
  defer(t, () => { void engine.stop(); });
  const { url } = await engine.start();
  assert.equal(url, `http://127.0.0.1:${port}/`);
  const st = await call(port, 'GET', '/api/status');
  assert.equal(st.status, 200);
  assert.deepEqual([st.json.bootstrap, st.json.accounts, st.json.pending], ['none', [], 0]);
  assert.equal((await call(port, 'GET', '/')).text, '<!doctype html><title>ReMail</title>');
  assert.deepEqual((await call(port, 'POST', '/api/editions')).json.code, 'bootstrap_unresolved');
  assert.equal((await call(port, 'GET', '/auth/google')).status, 500, 'OAuth not configured');
  await engine.stop();
  assert.equal(lines.length, 0, lines.join('|'));
  // A second start on the same data takes over immediately (clean stop released the instance claim).
  const again = await composeEngine(config, { webDir: web, log: (l) => lines.push(l) });
  await again.stop();
});

test('POST /api/sync: runs a sync pass and returns the fresh status; no parameters, 404 without poller, 403 foreign origin', async (t) => {
  const env = await withEnv(t);
  let passes = 0;
  const srv = await serve(t, env, { sync: { runNow: async () => { passes++; await env.s.sync.syncAll(); } } });
  env.deliver(A, { id: 'n1', internalDate: at('2026-11-26T07:00:00Z'), subject: 'Nová zpráva', body: 'Text' });
  const r = await srv.post('/api/sync');
  assert.equal(r.status, 200);
  assert.equal(passes, 1);
  assert.equal(r.json.pending, 1, 'the delivered message is synced and pending');
  assert.equal((await srv.post('/api/sync', { account: A })).json.code, 'bad_request');
  assert.equal((await srv.post('/api/sync', {}, { origin: 'http://evil.example' })).status, 403);
  assert.equal(passes, 1);
  const bare = await serve(t, env);
  assert.equal((await bare.post('/api/sync')).status, 404);
});

test('/api/unsubscribe: the offer reads the DB, the verified target only on a guarded POST', async (t) => {
  const env = await withEnv(t);
  const srv = await serve(t, env);
  const U = 'https://list.example/u?t=TOK1';
  env.deliver(A, { id: 'n1', internalDate: at('2026-11-26T07:00:00Z'), from: 'Alfa <news@alfa.example>', subject: 'Alfa',
    body: 'Novinky týdne.', headers: [{ name: 'List-Unsubscribe', value: `<${U}>` }] });
  await env.s.sync.syncAll();
  env.or.push({ content: edition({ zajimave: [item('Alfa', ['#1'])] }) });
  assert.equal((await srv.post('/api/editions')).status, 202);
  await env.s.builds.whenIdle();
  const id = env.s.queries.list()[0].id;
  const gets = env.gmail.count('getFull');
  const offer = await srv.get(`/api/unsubscribe/${id}/zajimave.0`);
  assert.equal(offer.status, 200, offer.text);
  assert.deepEqual(offer.json, [{ ref: '#1', from: 'Alfa <news@alfa.example>', source: 'header' }]);
  assert.equal(env.gmail.count('getFull'), gets);
  assert.equal((await srv.post(`/api/unsubscribe/${id}/zajimave.0`, { ref: '#1' }, { origin: 'http://evil.example' })).status, 403);
  const ok = await srv.post(`/api/unsubscribe/${id}/zajimave.0`, { ref: '#1' });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json, { ok: true, href: U });
  assert.match(String(ok.headers['cache-control']), /no-store/);
  assert.equal((await srv.post(`/api/unsubscribe/${id}/zajimave.0`, {})).status, 400);
  assert.equal((await srv.post(`/api/unsubscribe/${id}/zajimave.0`, { ref: '#2' })).status, 404);
  assert.equal((await srv.get(`/api/unsubscribe/${id}/zajimave.5`)).status, 404);
});

test('POST /api/links/resolve: guarded like a mutation, never cached, Gmail fallback instead of a target', async (t) => {
  const env = await withEnv(t, { links: true });
  const srv = await serve(t, env);
  const id = await publishOne(env, srv);
  const refused = await srv.post('/api/links/resolve', { editionId: id, ref: '[URL1]' }, { origin: 'http://evil.example' });
  assert.equal(refused.status, 403);
  const ok = await srv.post('/api/links/resolve', { editionId: id, ref: '[URL1]' });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json, { ok: true, href: 'https://example.org/rsvp' });
  assert.match(String(ok.headers['cache-control']), /no-store/);
  for (const body of [{ editionId: '1', ref: '[URL1]' }, { editionId: id }, { editionId: id, ref: 'javascript:x' }, { editionId: id, ref: '[URL1]', itemId: 5 }]) {
    assert.equal((await srv.post('/api/links/resolve', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await srv.post('/api/links/resolve', { editionId: id, ref: '[URL9]' })).status, 404);
  assert.equal((await srv.post('/api/links/resolve', { editionId: 999, ref: '[URL1]' })).status, 404);
});
