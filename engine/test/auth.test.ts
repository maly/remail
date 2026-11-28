import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isEngineError } from '../src/errors.ts';
import { A, B, at, edition, item, testEngine } from './harness.ts';

// Authentication messages (§14 Autentizační zpráva): available independently of editions through Jev, the list never
// shows codes, the local detail extracts them at request time, displaying changes no delta. The editor still gets the
// message, masked ([KÓD]); no model input and no stored artifact contains the code.

const CODE = '482913';

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

async function withAuth(t: Parameters<typeof testEngine>[0]) {
  const env = testEngine(t);
  env.deliver(A, { id: 'otp', internalDate: at('2026-11-26T07:50:00Z'), from: 'Banka <noreply@banka.example.com>',
    subject: `Váš ověřovací kód ${CODE}`,
    body: `Dobrý den,\n\nváš ověřovací kód pro přihlášení je ${CODE}. Platí 10 minut.\n\nPřihlásit se odkazem: https://banka.example.com/login?token=Zx81Kq\nNápověda: https://banka.example.com/napoveda` });
  env.deliver(B, { id: 'news', internalDate: at('2026-11-26T07:40:00Z'), subject: 'Novinky', body: 'Běžná zpráva.' });
  await env.s.sync.syncAll();
  env.jev.push({ choices: { message_type: 'Autentizace' } }, { choices: { message_type: 'Newsletter' } });   // newest first
  await env.s.jevWorker.runOnce();
  return env;
}

test('list without codes, local detail with codes and safe links, delta untouched, SSE auth_message', async (t) => {
  const env = await withAuth(t);
  assert.ok(env.s.seen.some((e) => e.type === 'auth_message' && e.data.gmailId === 'otp'));
  const states = env.states();

  const list = env.s.queries.authMessages();
  assert.equal(list.length, 1);
  assert.equal(list[0].gmailId, 'otp');
  assert.ok(!JSON.stringify(list).includes(CODE), 'list leaks the code');
  assert.match(list[0].subject, /\[KÓD\]/);

  const d = env.s.queries.authDetail(A, 'otp');
  assert.ok(d.codes.includes(CODE));
  assert.deepEqual(d.links.map((l) => [l.href, l.sensitive]), [
    ['https://banka.example.com/login?token=Zx81Kq', true], ['https://banka.example.com/napoveda', false]]);
  assert.equal(d.gmailUrl, 'https://mail.google.com/mail/?authuser=a%40example.test#all/otp');
  assert.deepEqual(env.states(), states);
  assert.deepEqual(env.pending().sort(), [`${A}/otp`, `${B}/news`]);
  assert.throws(() => env.s.queries.authDetail(B, 'news'), (e) => isEngineError(e, 'not_found'));

  // Only the last AUTH_WINDOW_H hours.
  env.clock.advance(25 * 3_600_000);
  assert.deepEqual(env.s.queries.authMessages(), []);
});

test('the editor gets the auth message masked; no request or artifact contains the code', async (t) => {
  const env = await withAuth(t);
  assert.ok(!JSON.stringify(env.jev.requests).includes(CODE), 'Jev request leaks the code');
  env.or.push({ content: edition({ stalo_se: [item('Přihlášení do banky', ['#2'])], dalsi: [item('Novinky', ['#1'])] }) });
  const r = await env.run() as { buildId: number };
  assert.equal(env.build(r.buildId).status, 'published', String(env.build(r.buildId).fail_detail));
  const user = readFileSync(join(env.dir, 'artifacts', 'builds', String(r.buildId), 'user.md'), 'utf8');
  assert.match(user, /\[KÓD\]/);
  assert.ok(!JSON.stringify(env.or.bodies).includes(CODE), 'editor request leaks the code');
  assert.ok(!JSON.stringify(env.or.bodies).includes('Zx81Kq'), 'editor request leaks the magic link token');
  for (const f of files(join(env.dir, 'artifacts'))) {
    const text = readFileSync(f, 'utf8');
    assert.ok(!text.includes(CODE), `${f} contains the code`);
    assert.ok(!text.includes('Zx81Kq'), `${f} contains the magic link`);
  }
  // The magic link stays non-clickable in the edition source panel.
  const src = env.s.queries.source(r.buildId, '#2');
  assert.ok(src.body.filter((s) => s.t === 'link').every((s) => (s as { href: string | null }).href !== 'https://banka.example.com/login?token=Zx81Kq'));
  // Auth messages stay listed after publication (in any state) while inside the window.
  assert.equal(env.s.queries.authMessages().length, 1);
});
