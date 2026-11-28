import test from 'node:test';
import assert from 'node:assert/strict';
import { extractText, messageFields, htmlReason, ballastShare } from '../src/message.js';
import { maskUrls } from '../src/mask.js';
import { buildRequest } from '../src/jev.js';

// Synthetic messages (T5 preprocessing spike). Reserved domains, made-up code and token.
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');
const leaf = (mimeType, data) => ({ mimeType, body: { size: Buffer.byteLength(data), data: b64(data) } });
const plain = (s) => leaf('text/plain', s);
const html = (s) => leaf('text/html', s);
const alt = (...parts) => ({ mimeType: 'multipart/alternative', parts });
const related = (...parts) => ({ mimeType: 'multipart/related', parts });
const image = (name) => ({ mimeType: 'image/png', filename: name, body: { attachmentId: 'ATT-' + name, size: 100 } });
const outOfLineHtml = { mimeType: 'text/html', body: { size: 900000, attachmentId: 'BIGHTML' } };
const wrap = (body) => `<!DOCTYPE html><html><head><title>Mail</title></head><body>${body}</body></html>`;

const OTP = '482913';
const AUTH_URL = 'https://auth.example.test/verify?token=SYNTHETIC-NOT-A-SECRET-0001';
const STUB = 'Pokud se vám e-mail nezobrazuje správně, zobrazte si jej v prohlížeči: https://mail.example.test/view/1';
const PROMO = wrap(`<h1>Podzimní výprodej</h1>
<p>Vybrali jsme pro vás hry se slevou až devadesát procent. Nabídka platí do neděle a týká se celého katalogu
strategických her, budovatelských simulací i klasických adventur.</p>
<p><a href="https://shop.example.test/sale">Prohlédnout výprodej</a></p>`);

// itfitness.eu-like: the same full HTML document sent as text/plain and as text/html.
const TEMPLATE_DOC = `<!DOCTYPE html><html><head><meta charset="utf-8">
${'<style type="text/css">.c{color:#333;font-family:Arial,sans-serif;font-size:14px} td{padding:0}</style>\n'.repeat(7)}
<!--[if mso]><style>table{border-collapse:collapse}</style><![endif]-->
</head><body><table width="100%"><tr><td class="c">
<h1>Pozvánka na kurz</h1>
<p>Zveme vás na kurz bezpečnosti práce s nástroji pro správu serverů. Kurz proběhne online ve dvou blocích,
dopoledne teorie a odpoledne praktická cvičení na připravených virtuálních strojích.</p>
<p><a href="https://kurzy.example.test/prihlaska">Přihlásit se na kurz</a></p>
</td></tr></table></body></html>`;

// sofo.cz-like: readable text followed by HTML comments wrapping long base64 runs.
const B64_RUN = 'iVBOR' + Buffer.alloc(4500, 7).toString('base64');
const INVOICE = 'Faktura za služby hostingu za listopad je připravena. Částka bude uhrazena automaticky z uložené karty. Děkujeme, že využíváte naše služby.';

// Legitimate topic: a tip about HTML; the code is real content of the message.
const CODE = '<div class="karta">\n  <p>Obsah</p>\n</div>\n<style>\n.karta { padding: 8px; }\n</style>';
const TUTORIAL = `Tip týdne: jednoduchá karta\n\nKód:\n${CODE}\n\nKartu vložte do šablony.`;
const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

test('stub text/plain: the HTML alternative with the real content is used (branch A)', () => {
  const body = extractText(alt(plain(STUB), related(html(PROMO), image('logo.png'))));
  assert.match(body, /Podzimní výprodej/);
  assert.match(body, /Prohlédnout výprodej/);
  assert.doesNotMatch(body, /prohlížeči/);
});

test('stub text/plain hiding an OTP: the code comes back from HTML (branch A)', () => {
  const p = alt(
    plain('If this email does not display correctly, view it in your browser: https://mail.example.test/view/2'),
    html(wrap(`<p>Someone is trying to log in to your account from a new device. Use the following security code to confirm the login:</p><p><b>${OTP}</b></p><p>The code expires in 30 minutes.</p>`)),
  );
  assert.match(maskUrls(extractText(p)).masked, new RegExp(OTP));
});

test('a very short HTML behind a "view in browser" stub is used thanks to the phrase (branch B)', () => {
  const p = alt(plain('Having trouble viewing this email? https://mail.example.test/view/3'), html(wrap(`<p>Your security code: <b>${OTP}</b></p>`)));
  assert.equal(htmlReason('Having trouble viewing this email? https://mail.example.test/view/3', `Your security code: ${OTP}`), 'stub_phrase');
  assert.match(extractText(p), new RegExp(OTP));
});

test('complete text/plain keeps priority, also when HTML is much longer', () => {
  const full = 'Dobrý den,\n\nzasíláme vyúčtování služeb za říjen. Celková částka 1 250 Kč bude stržena z vašeho účtu 15. listopadu. Podrobný rozpis najdete v zákaznickém portálu.\n\nS pozdravem\nZákaznická podpora Example';
  const footer = 'Tento e-mail byl odeslán automaticky, neodpovídejte na něj. Společnost Example s.r.o., sídlo Testovací 1, zapsaná v obchodním rejstříku. '.repeat(4);
  assert.equal(extractText(alt(plain(full), html(wrap(`<p>${full}</p><p>${footer}</p>`)))), full);
});

test('short complete plain with a "view in browser" line and an equivalent HTML stays plain', () => {
  const p = 'View this email in your browser: https://news.example.test/view/7\n\nVersion 2.0.15 released\nBugfixes for the space platform logistics.';
  assert.equal(extractText(alt(plain(p), html(wrap('<p><a href="https://news.example.test/view/7">View this email in your browser</a></p><h2>Version 2.0.15 released</h2><p>Bugfixes for the space platform logistics.</p>')))), p);
});

test('short personal message with an HTML twin stays plain', () => {
  const p = 'Ahoj, pošli mi to prosím zítra. Díky, Petr';
  assert.equal(extractText(alt(plain(p), html(`<div dir="ltr">${p}</div>`))), p);
});

test('image-only HTML never replaces a stub text/plain', () => {
  const p = alt(plain(STUB), html(wrap('<a href="https://shop.example.test/a"><img src="https://cdn.example.test/b.png" alt="Sleva"></a>')));
  assert.equal(extractText(p), STUB);
});

test('OTP in a complete text/plain survives extraction and URL masking', () => {
  const t = `Váš ověřovací kód je ${OTP}. Platí 10 minut. Pokud jste o kód nežádali, zprávu ignorujte.`;
  const body = extractText(alt(plain(t), html(wrap(`<p>Váš ověřovací kód je <strong>${OTP}</strong>. Platí 10 minut.</p><p>Pokud jste o kód nežádali, zprávu ignorujte.</p>`))));
  assert.equal(maskUrls(body).masked, t);
});

test('dirty text/plain (whole HTML template) is replaced by the clean HTML twin (branch C)', () => {
  const body = extractText(alt(plain(TEMPLATE_DOC), html(TEMPLATE_DOC)));
  assert.match(body, /Pozvánka na kurz/);
  assert.match(body, /Přihlásit se na kurz/);
  assert.doesNotMatch(body, /<td|mso|font-family|<!--/);
  assert.ok(ballastShare(TEMPLATE_DOC) >= 0.25);
  assert.equal(ballastShare(body), 0);
});

test('dirty text/plain (base64 inside HTML comments) is replaced by the clean HTML twin (branch C)', () => {
  // The real sofo.cz plain starts with the comments (checked offline on the cached body).
  const p = alt(plain(`<!-- ${B64_RUN} -->\n<!-- ${B64_RUN} -->\n${INVOICE}`), related(html(wrap(`<p>${INVOICE}</p><img src="cid:logo">`)), image('logo.png')));
  const body = extractText(p);
  assert.equal(body, INVOICE);
});

test('HTML quoted as the topic of a message is not ballast: plain stays (branch C negative)', () => {
  // HTML shows the code escaped in <pre> …
  assert.equal(extractText(alt(plain(TUTORIAL), html(wrap(`<h2>Tip týdne: jednoduchá karta</h2><p>Kód:</p><pre>${escape(CODE)}</pre><p>Kartu vložte do šablony.</p>`)))), TUTORIAL);
  // … or only renders the example (no template marker in plain → C does not apply).
  const rendered = html(wrap('<h2>Tip týdne: jednoduchá karta</h2><p>Kód:</p><div class="karta"><p>Obsah</p></div><p>Kartu vložte do šablony.</p>'));
  assert.equal(extractText(alt(plain(TUTORIAL), rendered)), TUTORIAL);
  // … also with a long tracking URL (base64-like run) in plain …
  const withUrl = `${TUTORIAL}\n\nVíce: https://click.example.test/t/${'Ab9/'.repeat(60)}=`;
  assert.equal(extractText(alt(plain(withUrl), rendered)), withUrl);
  // … and when the topic is a whole HTML document (it is not at the start of plain).
  const page = 'Tip týdne: minimální stránka\n\nKód:\n<!DOCTYPE html>\n<html><head><style>.karta { padding: 8px; }</style></head>\n<body><div class="karta"><p>Obsah</p></div></body></html>\n\nUložte jako index.html.';
  const pageHtml = html(wrap('<h2>Tip týdne: minimální stránka</h2><p>Kód:</p><div class="karta"><p>Obsah</p></div><p>Uložte jako index.html.</p>'));
  assert.equal(extractText(alt(plain(page), pageHtml)), page);
});

test('dirty text/plain stays when the clean HTML lacks its content (branch C guard)', () => {
  const dirty = TEMPLATE_DOC.replace('<h1>Pozvánka na kurz</h1>', '<h1>Pozvánka na kurz</h1><p>Rozpis plateb za listopad: nájem dvanáct tisíc, energie čtyři tisíce, internet šest set korun, pojištění osm set korun.</p>');
  const body = extractText(alt(plain(dirty), html(wrap('<p>Pozvánka na kurz bezpečnosti práce s nástroji pro správu serverů. Přihlásit se na kurz můžete online.</p>'))));
  assert.match(body, /Rozpis plateb za listopad/);
});

test('link targets from HTML never reach the Jev request; visible URLs are still masked', () => {
  const msg = {
    payload: {
      mimeType: 'multipart/alternative',
      headers: [{ name: 'Subject', value: 'Potvrďte e-mail https://x.example.test/s' }],
      parts: [
        plain('Pokud se vám e-mail nezobrazuje, zobrazte si jej v prohlížeči.'),
        html(wrap(`<p>Dobrý den, potvrďte prosím svou e-mailovou adresu kliknutím na tlačítko níže. Odkaz platí 24 hodin a pak vyprší.</p><p><a href="${AUTH_URL}">Potvrdit e-mail</a></p><p>Záložní odkaz: https://help.example.test/faq</p>`)),
      ],
    },
  };
  const { state } = buildRequest(messageFields(msg));
  assert.match(state.body, /Potvrdit e-mail/);
  assert.ok(!state.body.includes(AUTH_URL) && !state.body.includes('auth.example.test'));
  assert.match(state.body, /Záložní odkaz: \[URL\]/);
  assert.equal(state.subject, 'Potvrďte e-mail [URL]');
});

test('out-of-line HTML twin: non-empty plain is still returned, empty plain still fails', () => {
  assert.equal(extractText(alt(plain('Krátký text'), outOfLineHtml)), 'Krátký text');
  assert.throws(() => extractText(alt(plain('   '), outOfLineHtml)), { reason: 'body_not_inline' });
  assert.throws(() => extractText(alt({ mimeType: 'text/plain', body: { size: 900000, attachmentId: 'BIG' } }, html('<p>x</p>'))), { reason: 'body_not_inline' });
});
