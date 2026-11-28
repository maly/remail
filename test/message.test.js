import test from 'node:test';
import assert from 'node:assert/strict';
import { extractText, messageFields } from '../src/message.js';

const b64 = (s, enc = 'utf8') => Buffer.from(s, enc).toString('base64url');
const part = (mimeType, data, extra = {}) => ({ mimeType, body: { data: b64(data) }, ...extra });

test('multipart/alternative uses text/plain and does not duplicate the HTML twin', () => {
  const p = { mimeType: 'multipart/alternative', parts: [part('text/plain', 'Ahoj světe'), part('text/html', '<p>Ahoj světe</p>')] };
  assert.equal(extractText(p), 'Ahoj světe');
});

test('multipart/alternative without plain falls back to readable HTML text', () => {
  const p = {
    mimeType: 'multipart/alternative',
    parts: [{ mimeType: 'multipart/related', parts: [part('text/html', '<p>Text <img src="https://t.cz/pixel.gif"> zde</p>'), { mimeType: 'image/png', filename: 'logo.png', body: { attachmentId: 'A1' } }] }],
  };
  assert.equal(extractText(p), 'Text zde');
});

test('attachments (including text attachments) are ignored', () => {
  const p = {
    mimeType: 'multipart/mixed',
    parts: [
      part('text/plain', 'Tělo zprávy'),
      { mimeType: 'text/plain', filename: 'notes.txt', body: { attachmentId: 'X' } },
      part('text/plain', 'inline attachment', { headers: [{ name: 'Content-Disposition', value: 'attachment' }] }),
      { mimeType: 'application/pdf', filename: 'f.pdf', body: { attachmentId: 'Y' } },
    ],
  };
  assert.equal(extractText(p), 'Tělo zprávy');
});

test('a body text that Gmail moved out of line is reported as an error, not as empty text', () => {
  const p = { mimeType: 'multipart/mixed', parts: [{ mimeType: 'text/plain', body: { size: 900000, attachmentId: 'BIG' } }] };
  assert.throws(() => extractText(p), { reason: 'body_not_inline' });
});

test('HTML headings keep their original case', () => {
  assert.equal(extractText({ mimeType: 'text/html', body: { data: b64('<h1>Nadpis</h1><p>Text</p>') } }), 'Nadpis\n\nText');
});

test('non-UTF-8 charset (windows-1250) is decoded by the declared charset', () => {
  const bytes = Buffer.from([0x50, 0xf8, 0xed, 0x9e, 0x6c, 0x75, 0x9d, 0x6f, 0x75, 0xe8, 0x6b, 0xfd]); // "Příliš žluťoučký" subset: "Přížluťoučký"
  const p = { mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset="windows-1250"' }], body: { data: bytes.toString('base64url') } };
  assert.equal(extractText(p), 'Přížluťoučký');
});

test('headers and body are extracted together', () => {
  const msg = {
    payload: {
      mimeType: 'text/plain',
      headers: [
        { name: 'From', value: 'A <a@b.cz>' },
        { name: 'Subject', value: 'Předmět' },
        { name: 'Date', value: 'Mon, 1 Jan 2024 10:00:00 +0100' },
      ],
      body: { data: b64('Obsah') },
    },
  };
  assert.deepEqual(messageFields(msg), { date: 'Mon, 1 Jan 2024 10:00:00 +0100', from: 'A <a@b.cz>', subject: 'Předmět', body: 'Obsah' });
});
