import test from 'node:test';
import assert from 'node:assert/strict';
import { maskUrls } from '../src/mask.js';
import { messageFields } from '../src/message.js';

const b64 = (s, enc = 'utf8') => Buffer.from(s, enc).toString('base64url');

test('spec table: URLs with scheme, www and bare domain with path', () => {
  assert.equal(maskUrls('Otevřete https://example.com/verify?t=abc').masked, 'Otevřete [URL]');
  assert.equal(maskUrls('Více na www.example.com').masked, 'Více na [URL]');
  assert.equal(maskUrls('Novinky jsou na example.com/novinky').masked, 'Novinky jsou na [URL]');
});

test('spec table: HTML link keeps only its visible label (full pipeline)', () => {
  const msg = {
    payload: {
      mimeType: 'text/html',
      headers: [{ name: 'Subject', value: 'Registrace' }],
      body: { data: b64('<a href="https://example.com/t=abc">Potvrďte registraci</a>') },
    },
  };
  const f = messageFields(msg);
  assert.equal(f.body, 'Potvrďte registraci');
  assert.deepEqual(maskUrls(f.body), { masked: 'Potvrďte registraci', count: 0, segments: [{ text: 'Potvrďte registraci' }] });
});

test('a URL inside the link label is masked too', () => {
  const msg = { payload: { mimeType: 'text/html', body: { data: b64('<p>Klikněte: <a href="https://x.cz/a">https://x.cz/a</a></p>') } } };
  assert.equal(maskUrls(messageFields(msg).body).masked, 'Klikněte: [URL]');
});

test('e-mail addresses, OTP, amounts, invoice numbers stay untouched', () => {
  const text = 'Pište na jan.novak@example.com, kód 482913, faktura 2024-0012, částka 1.500 Kč, klíč sk_live_abc123.';
  const r = maskUrls(text);
  assert.equal(r.masked, text);
  assert.equal(r.count, 0);
});

test('subject is masked and multiple URLs are counted', () => {
  const r = maskUrls('Akce na https://a.cz a www.b.com!');
  assert.equal(r.masked, 'Akce na [URL] a [URL]!');
  assert.equal(r.count, 2);
});

test('segments reconstruct both the original and the masked text', () => {
  const text = 'Viz (https://a.cz/x). Konec';
  const r = maskUrls(text);
  assert.equal(r.segments.map((s) => s.text ?? s.original).join(''), text);
  assert.equal(r.segments.map((s) => s.text ?? s.masked).join(''), r.masked);
  assert.equal(r.masked, 'Viz ([URL]). Konec');
});
