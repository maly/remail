'use strict';
// All message content is inserted with textContent only — never as HTML.

const $ = (sel) => document.querySelector(sel);
const PAGE = 100;
let state = null;
let offset = 0;
let pollTimer = null;

async function api(path, method = 'GET', body = {}) {
  const res = await fetch(path, method === 'POST'
    ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : undefined);
  const data = await res.json().catch(() => null);
  if (!res.ok && (res.status !== 409 || data?.error)) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined && text !== null) e.textContent = String(text);
  if (cls) e.className = cls;
  return e;
}

function row(cells) {
  const tr = document.createElement('tr');
  for (const c of cells) {
    const td = document.createElement('td');
    c instanceof Node ? td.append(c) : (td.textContent = c ?? '');
    tr.append(td);
  }
  return tr;
}

const STATUS_LABEL = { ok: 'autorizováno', needs_reauth: 'vyžaduje novou autorizaci', unchecked: 'neověřeno' };

function renderAccounts(accounts) {
  const tbody = $('#accounts tbody');
  tbody.replaceChildren(...accounts.map((a) => {
    const reauth = el('a', 'Znovu autorizovat', 'button');
    reauth.href = `/auth/google?hint=${encodeURIComponent(a.email)}`;
    return row([a.email, el('span', STATUS_LABEL[a.status] || a.status, a.status === 'ok' ? 'ok' : 'bad'), reauth]);
  }));
  if (!accounts.length) tbody.append(row(['Žádný připojený účet', '', '']));
}

const n = (x) => Number(x).toLocaleString('cs-CZ');

function renderCache() {
  const s = state.scan;
  $('#scan-cache').textContent = `Zjistit počet zpráv za posledních ${state.cacheDays} dní`;
  if (!s) {
    $('#scan-info').replaceChildren(el('p', 'Kontrola zatím neproběhla.'));
  } else {
    const t = el('table');
    t.append(row(['Účet', 'příchozích zpráv v okně']));
    for (const [acc, c] of Object.entries(s.found)) t.append(row([acc, n(c)]));
    t.append(row(['Celkem', n(s.total)]));
    $('#scan-info').replaceChildren(
      el('p', `Kontrola ${s.id}: okno ${s.from} – ${s.cutoff} (${s.hours ? `${s.hours} hodin` : `${s.days} dní`}, zafixováno při spuštění kontroly).`),
      t,
      el('p', `Ke stažení: ${n(s.toDownload)} zpráv` +
        (s.total > s.limit ? ` — ${n(s.limit)} nejnovějších z ${n(s.total)} (limit ${n(s.limit)}).` : ` (limit ${n(s.limit)} nepřekročen).`)),
    );
  }
  const m = state.corpus;
  $('#cache-info').textContent = m
    ? `V cache: ${m.id} (staženo ${m.createdAt}, okno ${m.from} – ${m.cutoff}) — ${n(m.count)} zpráv z ${n(m.selected)} vybraných, ` +
      `nově staženo ${n(m.downloaded)}, už v cache ${n(m.alreadyCached)}, chyb ${n(m.errorCount)}` +
      (m.scanId !== s?.id ? '. Pozor: cache je z dřívější kontroly.' : '.')
    : 'Cache je prázdná.';
}

function renderJob() {
  const j = state.job;
  const running = j?.status === 'running';
  $('#scan-cache').disabled = running || !state.accounts.length;
  $('#scan-cache-48h').disabled = running || !state.accounts.length;
  $('#download-cache').disabled = running || !state.scan;
  $('#start-run').disabled = running || !state.corpus;
  $('#jev-batch').disabled = running || !state.jevConfigured || !shownItems.length;
  $('#jev-batch').title = state.jevConfigured ? 'Znovu vyhodnotí Jevem všechny zprávy této stránky; předchozí výsledky zůstanou uložené' : 'Jev není nakonfigurován (TYPESAFE_API_KEY v .env)';
  if (!j) return ($('#job').textContent = '');
  const what = { scan: 'Kontrola počtu zpráv', download: 'Stahování do cache', jev: 'Vyhodnocení zobrazených zpráv Jevem' }[j.kind] ?? `Běh nad ${j.target}`;
  const progress = j.kind === 'scan'
    ? `nalezeno zpráv: ${j.done}${j.perAccount ? ' — ' + Object.entries(j.perAccount).map(([a, n]) => `${a}: ${n}`).join(', ') : ''}`
    : `${j.done} / ${j.total ?? '?'}` +
      (j.kind === 'jev' ? ` — vyhodnoceno ${j.evaluated ?? 0}, chyb ${j.errors ?? 0}` + (j.skipped ? `, přeskočeno (právě vyhodnocováno z detailu) ${j.skipped}` : '') +
        (j.lastError ? ` (poslední: ${j.lastError})` : '') : '');
  const status = { running: 'probíhá', done: 'dokončeno', error: 'CHYBA' }[j.status];
  $('#job').textContent = `${what}: ${status}, ${progress}${j.error ? ' — ' + j.error : ''}`;
}

async function refreshState() {
  const initial = state === null;
  const prevJob = state?.job;
  state = await api('/api/state');
  const w = $('#config-warning');
  w.hidden = state.configured;
  w.textContent = `Google OAuth není nakonfigurován. Nastavte GOOGLE_CLIENT_ID a GOOGLE_CLIENT_SECRET v .env (redirect URI: ${state.redirectUri}).`;
  renderAccounts(state.accounts);
  renderCache();
  renderJob();
  const running = state.job?.status === 'running';
  if (running && !pollTimer) pollTimer = setInterval(refreshState, 1000);
  if (!running && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  // A job finished since the last refresh, including one that ran entirely between two polls
  // (cache runs can finish before the first poll).
  const finished = !initial && !running && state.job &&
    (prevJob?.status === 'running' || prevJob?.startedAt !== state.job.startedAt);
  if (finished) {
    if (state.job.kind !== 'jev') offset = 0; // Jev results are shown on the same page
    await loadRun();
  }
}

function renderStats(run) {
  const box = $('#stats');
  if (!run) return box.replaceChildren(el('p', state?.corpus ? 'Nad touto cache zatím neproběhl žádný běh.' : 'Cache je prázdná.'));
  const t = el('table');
  t.append(row(['', 'zpracováno', 'se zásahem', 'beze změny', 'chyby', 'nahrazených URL']));
  const line = (name, s) => row([name, s.processed, s.changed, s.unchanged, s.errors, s.urls]);
  t.append(line('Celkem', run.stats));
  for (const [acc, s] of Object.entries(run.stats.perAccount)) t.append(line(acc, s));
  box.replaceChildren(el('p', `Poslední běh: ${run.startedAt} – ${run.finishedAt}`), t);
}

// Confidence as a background tint: low < 60 % ≤ medium < 80 % ≤ high < 95 % ≤ very high.
const confClass = (c) => (c >= 0.95 ? 'conf-vhigh' : c >= 0.8 ? 'conf-high' : c >= 0.6 ? 'conf-mid' : 'conf-low');

// One Jev dimension in the list: chosen value tinted by its confidence (exact value on hover).
function jevCell(a) {
  const td = el('td', a?.choice, a ? `jev ${confClass(a.confidence)}` : 'jev');
  if (a) td.title = `confidence ${pct(a.confidence)}`;
  return td;
}

let shownItems = []; // messages of the shown page, for "Vyhodnotit zobrazené"
let loadSeq = 0;
async function loadRun() {
  const seq = ++loadSeq; // ignore responses overtaken by a newer request (typing in search)
  const run = state?.corpus ? await api(`/api/run?filter=${$('#filter').value}&q=${encodeURIComponent($('#search').value)}&offset=${offset}&limit=${PAGE}`) : null;
  if (seq !== loadSeq) return;
  renderStats(run);
  const tbody = $('#messages tbody');
  if (!run) { tbody.replaceChildren(); $('#page').textContent = ''; return; }
  shownItems = run.items.filter((m) => m.status !== 'error').map(({ account, id }) => ({ account, id }));
  renderJob();
  tbody.replaceChildren(...run.items.map((m, i) => {
    const tr = row([offset + i + 1, m.account, new Date(m.internalDate).toISOString(), m.from ?? '—', m.subject ?? '—', m.status, m.urls, m.error || '']);
    for (const d of run.dimensions) tr.append(jevCell(m.jev?.[d.key]));
    tr.title = `Message ID ${m.id}`;
    tr.addEventListener('click', () => showDetail(m));
    return tr;
  }));
  $('#page').textContent = `${run.total ? offset + 1 : 0}–${Math.min(offset + PAGE, run.total)} z ${run.total}`;
  $('#prev').disabled = offset === 0;
  $('#next').disabled = offset + PAGE >= run.total;
}

function renderSegments(target, parts, mode) {
  target.replaceChildren();
  for (const p of parts) {
    if (p.text !== undefined) target.append(p.text);
    else if (mode === 'orig') target.append(el('mark', p.original, 'url'));
    else if (mode === 'masked') target.append(el('mark', p.masked, 'tok'));
    else target.append(el('del', p.original), el('ins', p.masked));
  }
}

// --- Jev L0 -----------------------------------------------------------------
let detailMsg = null; // message shown in the detail; late Jev responses for another message are ignored
const pct = (x) => `${(x * 100).toLocaleString('cs-CZ', { maximumFractionDigits: 1 })} %`;

function renderJev(v) {
  const e = v.evaluation;
  $('#jev-run').textContent = e ? 'Vyhodnotit znovu' : 'Vyhodnotit Jevem';
  $('#jev-status').textContent = (e
    ? `Poslední vyhodnocení ${e.evaluatedAt}, model ${e.model}, vstupních tokenů ${e.usage?.input_tokens ?? '?'} (celkem vyhodnocení: ${v.count})`
    : 'Zatím nevyhodnoceno.') + (state?.jevConfigured ? '' : ' Jev není nakonfigurován (TYPESAFE_API_KEY v .env).');
  $('#jev').hidden = !e;
  if (!e) return $('#jev tbody').replaceChildren();
  $('#jev tbody').replaceChildren(...v.dimensions.map((d) => {
    const a = e.answers[d.key];
    const list = el('ol');
    // probabilities of all options, highest first
    for (const [option, p] of Object.entries(a.probabilities).sort((x, y) => y[1] - x[1])) {
      list.append(el('li', `${option}: ${pct(p)}`, option === a.choice ? 'top' : undefined));
    }
    const probs = el('details');
    probs.append(el('summary', 'zobrazit'), list);
    const tr = row([d.label, a.choice, pct(a.confidence), probs]);
    tr.children[1].className = confClass(a.confidence);
    return tr;
  }));
}

async function loadJev(m, method) {
  $('#jev-error').hidden = true;
  $('#jev-run').disabled = true;
  if (method === 'POST') $('#jev-status').textContent = 'Vyhodnocuji…';
  try {
    const v = method === 'POST'
      ? await api('/api/jev', 'POST', { account: m.account, id: m.id })
      : await api(`/api/jev?account=${encodeURIComponent(m.account)}&id=${encodeURIComponent(m.id)}`);
    if (detailMsg === m) renderJev(v);
    if (method === 'POST') loadRun(); // show the new result in the list too
  } catch (e) {
    if (detailMsg !== m) return;
    $('#jev-error').textContent = `Chyba Jevu: ${e.message}`;
    $('#jev-error').hidden = false;
    if (method === 'POST') $('#jev-status').textContent = 'Předchozí výsledek (pokud existuje) zůstává uložen.';
  } finally {
    if (detailMsg === m) $('#jev-run').disabled = false;
  }
}

$('#jev-run').addEventListener('click', () => detailMsg && loadJev(detailMsg, 'POST'));

async function showDetail(m) {
  detailMsg = m;
  $('#jev tbody').replaceChildren();
  $('#jev').hidden = true;
  $('#jev-status').textContent = '';
  $('#jev-error').hidden = true;
  $('#jev-run').disabled = m.status === 'error';
  if (m.status !== 'error') loadJev(m, 'GET'); // stored result only; Jev is called on the button alone
  $('#detail').hidden = false;
  $('#detail-meta').textContent = `Načítám ${m.account} / ${m.id} z cache…`;
  for (const id of ['#orig', '#masked', '#diff']) $(id).replaceChildren();
  try {
    const d = await api(`/api/message?account=${encodeURIComponent(m.account)}&id=${encodeURIComponent(m.id)}`);
    $('#detail-meta').textContent = `${m.account} / ${m.id} — Od: ${d.from} — Datum: ${d.date} — nahrazených URL: ${d.subject.count + d.body.count}`;
    const parts = [{ text: 'Předmět: ' }, ...d.subject.segments, { text: '\n\n' }, ...d.body.segments];
    renderSegments($('#orig'), parts, 'orig');
    renderSegments($('#masked'), parts, 'masked');
    renderSegments($('#diff'), parts, 'diff');
  } catch (e) {
    $('#detail-meta').textContent = `Chyba při načtení zprávy: ${e.message}`;
  }
  $('#detail').scrollIntoView();
}

$('#check-accounts').addEventListener('click', async () => {
  $('#check-accounts').disabled = true;
  try { renderAccounts(await api('/api/accounts/check', 'POST')); } finally { $('#check-accounts').disabled = false; }
});
$('#scan-cache').addEventListener('click', async () => { await api('/api/cache/scan', 'POST'); await refreshState(); });
$('#scan-cache-48h').addEventListener('click', async () => { await api('/api/cache/scan', 'POST', { hours: 48 }); await refreshState(); });
$('#download-cache').addEventListener('click', async () => { await api('/api/cache/download', 'POST'); await refreshState(); });
$('#start-run').addEventListener('click', async () => { await api('/api/run', 'POST'); await refreshState(); });
$('#jev-batch').addEventListener('click', async () => {
  try {
    await api('/api/jev/batch', 'POST', { items: shownItems });
  } catch (e) {
    $('#job').textContent = `Chyba Jevu: ${e.message}`;
    return;
  }
  await refreshState();
});
$('#filter').addEventListener('change', () => { offset = 0; loadRun(); });
let searchTimer = null;
$('#search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { offset = 0; loadRun(); }, 300);
});
$('#prev').addEventListener('click', () => { offset = Math.max(0, offset - PAGE); loadRun(); });
$('#next').addEventListener('click', () => { offset += PAGE; loadRun(); });

(async () => {
  await refreshState();
  await loadRun();
  if (state.accounts.length) $('#check-accounts').click();
})();
