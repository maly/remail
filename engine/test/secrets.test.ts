// Secret/code redaction reused from T11/T15/T18/T20 (architecture §8.1 step 3), the local isAuth fallback, the Jev
// input and the local auth detail. Codes never reach any model input.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTextPipeline } from '../src/text/pipeline.ts';
import { isAuthSubject, propagateSecrets, redactField, redactLetterCodes, redactPickup, redactSecrets } from '../src/text/secrets.ts';
import { fixture, raw } from './fixtures/text/make.ts';

const tp = createTextPipeline();

test('T11 keyword rule (all messages) and auth token rule (auth only, years kept)', () => {
  assert.deepEqual(redactSecrets('Váš ověřovací kód: 482913.', false), { text: 'Váš ověřovací kód: [KÓD].', secrets: ['482913'] });
  assert.deepEqual(redactSecrets('Objednávka 2026 kód AB12CD a 12345', false).secrets, []);
  const a = redactSecrets('Kód AB12CD, rok 2026, cena 1299', true);
  assert.equal(a.text, 'Kód [KÓD], rok 2026, cena [KÓD]');
});

test('T20 letter codes, pickup context, code line; T15 pickup rule', () => {
  assert.deepEqual(redactLetterCodes('Verification code: GBYDPP'), { text: 'Verification code: [KÓD]', secrets: ['GBYDPP'] });
  assert.equal(redactLetterCodes('Verification code below').text, 'Verification code below');
  assert.deepEqual(redactPickup('Kód pro vyzvednutí: 778812'), { text: 'Kód pro vyzvednutí: [KÓD]', codes: ['778812'] });
  assert.equal(redactField('Zadejte kód 123456 v AlzaBoxu', { isAuth: false, pickupContext: true }).text, 'Zadejte kód [KÓD] v AlzaBoxu');
  assert.equal(redactField('Zadejte kód 123456', { isAuth: false, pickupContext: false }).text, 'Zadejte kód 123456');
  assert.equal(redactField('Váš kód:\n  QXRTZK  \nPlatí 2026', { isAuth: true, pickupContext: false }).text, 'Váš kód:\n  [KÓD]  \nPlatí 2026');
});

test('placeholders are protected during redaction ([URL12] is never a code)', () => {
  const r = redactField('Heslo: [URL12] a PIN 1234, odkaz [URL3456]', { isAuth: true, pickupContext: false });
  assert.equal(r.text, 'Heslo: [URL12] a PIN [KÓD], odkaz [URL3456]');
  assert.deepEqual(r.secrets, ['1234']);
});

test('propagation: a secret found anywhere is removed from every field (word-bounded)', () => {
  assert.equal(propagateSecrets('Kód 482913 platí, 4829130 ne', ['482913', '12']), 'Kód [KÓD] platí, 4829130 ne');
  const p = tp.prepare(raw(1, 'Zadejte 482913 do aplikace.', { subject: 'Ověřovací kód 482913', from: 'Banka 482913 <b@example.com>' }), { isAuth: false });
  assert.equal(p.subject, 'Ověřovací kód [KÓD]');
  assert.equal(p.body, 'Zadejte [KÓD] do aplikace.');
  assert.equal(p.from, 'Banka [KÓD] <b@example.com>');
});

test('auth fixture: codes redacted, magic link substituted and sensitive, nothing of it in the editor input', () => {
  const r = raw(2, fixture('auth.txt'), { subject: 'Ověření přihlášení' });
  const p = tp.prepare(r, { isAuth: false });
  assert.equal(p.isAuth, true); // AUTH_SUBJECT fallback
  assert.doesNotMatch(`${p.subject}\n${p.body}`, /482913|77881234|QX7R2KD9|login\.example\.com/);
  assert.deepEqual(p.links, [{ local: 1, href: 'https://login.example.com/magic?token=QX7R2KD9', sensitive: true }]);
  const ei = tp.editorInput({ label: 'ranní', at: Date.UTC(2026, 10, 26, 6), accounts: ['me@example.com'], unsyncedAccounts: [],
    messages: [{ n: 1, raw: r, prepared: p, snippets: null, fallback: 'not_candidate' }] });
  const persisted = JSON.stringify([ei.system, ei.user, ei.manifest, ei.prepared]);
  assert.doesNotMatch(persisted, /482913|77881234|QX7R2KD9/);
});

test('a link whose href carries a redacted secret becomes sensitive', () => {
  const p = tp.prepare(raw(3, 'Ověřovací kód: 591357. Nebo https://shop.example.com/a?c=591357'), { isAuth: false });
  assert.equal(p.links[0].sensitive, true);
});

test('Jev input: [URL] masking + secret redaction + normalization, no codes, no URLs', () => {
  const j = tp.jevText(raw(2, fixture('auth.txt'), { subject: 'Ověření přihlášení' }));
  assert.equal(j.subject, 'Ověření přihlášení');
  assert.equal(j.body, 'Dobrý den,\n\nváš ověřovací kód je [KÓD]. Platí 10 minut.\n\nNebo se přihlaste odkazem: [URL]\n\nKód pro vyzvednutí [KÓD] nepotřebujete.\n\nVáš tým Example');
  const k = tp.jevText(raw(3, 'PIN 4321, viz ⟦1⟧ [URL4]', { subject: 'Kód 4321' }));
  assert.equal(k.subject, 'Kód [KÓD]');
  assert.equal(k.body, 'PIN [KÓD], viz 〚1〛 ［ＵＲＬ4］');
});

test('local auth detail extracts the codes and links from the original (nothing stored)', () => {
  const d = tp.extractAuthSecrets(raw(2, fixture('auth.txt'), { subject: 'Přihlášení' }));
  assert.deepEqual(d.codes, ['482913', '77881234']);
  assert.deepEqual(d.links, [{ local: 1, href: 'https://login.example.com/magic?token=QX7R2KD9', sensitive: true }]);
});

test('AUTH_SUBJECT: word-start anchored, no false positives on shopping/spinning/decoder', () => {
  for (const s of ['Ověřte svůj e-mail', 'Your verification code', 'Váš kód', 'PIN k kartě', 'OTP', 'Sign-in attempt', 'Log in to X',
    'Reset hesla', 'Password reset', 'Dokončete registraci', 'Aktivace účtu', 'Přihlášení do účtu', 'Promo code inside']) assert.equal(isAuthSubject(s), true, s);
  for (const s of ['Shopping week', 'Spinning class', 'Decoder review', 'Týdenní přehled', 'Pinterest digest', 'Codex update']) assert.equal(isAuthSubject(s), false, s);
});

test('review O8: bare "code is" / "kód je" / "your code" style phrases redact the code in every message', () => {
  const hit: Array<[string, string]> = [
    ['Your code is 482913.', 'Your code is [KÓD].'],
    ['Your code: 482913', 'Your code: [KÓD]'],
    ['Váš kód je 482913', 'Váš kód je [KÓD]'],
    ['Tvůj kód: 5520-11', 'Tvůj kód: [KÓD]'],
    ['Kód je: A7K2Q9', 'Kód je: [KÓD]'],
    ['The code is 7731 and expires soon', 'The code is [KÓD] and expires soon'],
    ['Your confirmation code: 771204', 'Your confirmation code: [KÓD]'],
    ['Authentication code 551203', 'Authentication code [KÓD]'],
    ['SMS kód 9931', 'SMS kód [KÓD]'],
    ['Aktivační kód: 88X21Q', 'Aktivační kód: [KÓD]'],
  ];
  for (const [input, out] of hit) assert.equal(redactSecrets(input, false).text, out, input);
  // Unchanged: no authentication phrase (order numbers, years, prices, promo codes, a bare "kód").
  for (const input of ['Objednávka 2026 kód AB12CD a 12345', 'Slevový kód LETO2026', 'Use promo code SAVE20 today',
    'Kód produktu 4411-B', 'Zadejte kód 123456']) {
    assert.deepEqual(redactSecrets(input, false).secrets, [], input);
  }
  // Propagates into the Jev input as well.
  const j = tp.jevText(raw(1, 'Ahoj, your code is 482913. Díky', { subject: 'Info' }));
  assert.doesNotMatch(j.body, /482913/);
});
