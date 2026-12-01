// Mock engine API for `npm run dev:mock` / `preview:mock`: same paths, status codes and SSE framing as the
// architecture doc §12, served from synthetic fixtures with a simulated build. Never used in the production build.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import type {
  BootstrapDto, BuildPhase, DoneMessageDto, DoneStateDto, EditionView, ExplanationDto, FeedbackInput, ResearchDto, SavedItemDto, ServerEvent, StatusDto,
} from '../../../src/types.ts';
import * as fx from './fixtures.ts';
import { createPolicyMock, MockPolicyError } from './policy.ts';

type Next = (err?: unknown) => void;
type Mw = (req: IncomingMessage, res: ServerResponse, next: Next) => void;

const H = 3600_000;
const PHASES: BuildPhase[] = ['sync', 'snapshot', 'preprocess', 'freeze', 'editor', 'validate', 'assemble', 'publish'];

export function createMockEngine(opts: { bootstrap?: BootstrapDto['status'] } = {}) {
  const now = () => Date.now();
  const t0 = now();
  const doneMsgs = new Map<string, DoneMessageDto>();
  const views = new Map<number, EditionView>();
  const add = (v: EditionView) => views.set(v.buildId, v);
  add(fx.buildView(1, t0 - 80 * H, 'ranní', 'scheduled', 'full')); // expired → 410
  add(fx.buildView(2, t0 - 50 * H, 'odpolední', 'scheduled', 'sparse'));
  add(fx.buildView(3, t0 - 26 * H, 'ranní', 'scheduled', 'full'));
  add(fx.buildView(4, t0 - 2 * H, 'ranní', 'scheduled', 'incomplete'));
  let nextId = 5;
  let pending = 14;
  let boot: BootstrapDto['status'] = opts.bootstrap ?? 'resolved';
  let active: StatusDto['activeBuild'] = null;
  const feedback: Array<FeedbackInput & { id: number }> = [];
  const clients = new Set<ServerResponse>();
  // Uloženo na později: saved items survive the 72 h window of their edition (newest save first).
  const saved: SavedItemDto[] = [];
  const dones = new Map<string, DoneStateDto>();
  // Zjisti víc: a research "runs" 6 s, a follow-up 4 s (synthetic answers).
  const researches = new Map<string, ResearchDto>();
  const finishLater = (key: string, ms: number, make: () => ResearchDto) => setTimeout(() => {
    if (!researches.has(key)) return;
    const r = make();
    researches.set(key, r);
    emit({ type: 'research_changed', data: { editionId: r.editionId, itemId: r.itemId, status: r.status } });
    emit({ type: 'status', data: status() });
  }, ms);
  // Vysvětli: an answer "takes" 1.5 s and is stored per item and normalized subject (a reopened one answers at once).
  const explanations = new Map<string, ExplanationDto>();
  let explanationId = 0;
  // Kalibrace redakce: stateful policy service; an analysis "runs" 5 s.
  const policy = createPolicyMock(now);
  const activeResearch = () => [...researches.values()].filter((r) => r.status === 'running' || r.status === 'queued').length;

  const status = (): StatusDto => ({ ...fx.status(now(), { pending, activeBuild: active, bootstrap: boot }),
    research: { enabled: true, available: true, active: activeResearch(),
      budget: { day: '2026-11-26', committedUsd: 0.86, capUsd: 5, maxRequestUsd: 3, basis: 'api_list_price_equivalent' } } });
  const emit = (e: ServerEvent) => {
    for (const c of clients) c.write(`event: ${e.type}\ndata: ${JSON.stringify(e.data)}\n\n`);
  };
  const visible = () => [...views.values()].filter((v) => v.publishedAt > now() - 72 * H).sort((a, b) => b.publishedAt - a.publishedAt);

  function simulateBuild() {
    const id = nextId++;
    const startedAt = now();
    active = { id, phase: 'sync', startedAt, deadlineAt: startedAt + 600_000 };
    let i = 0;
    const step = () => {
      if (i < PHASES.length) {
        active = { ...active!, phase: PHASES[i] };
        emit({ type: 'build', data: { id, status: 'building', phase: PHASES[i] } });
        emit({ type: 'status', data: status() });
        i++;
        setTimeout(step, PHASES[i - 1] === 'editor' ? 4000 : 900);
        return;
      }
      const v = fx.buildView(id, now(), 'mimořádné', 'adhoc', 'full');
      add(v);
      active = null;
      pending = 0;
      emit({ type: 'build', data: { id, status: 'published', phase: 'done' } });
      emit({ type: 'edition_published', data: { id, publishedAt: v.publishedAt } });
      emit({ type: 'status', data: status() });
    };
    step();
    return id;
  }

  const send = (res: ServerResponse, code: number, body: unknown, extra: Record<string, string> = {}) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra });
    res.end(JSON.stringify(body));
  };
  const err = (res: ServerResponse, code: number, error: string, c: string) => send(res, code, { error, code: c });
  const readBody = (req: IncomingMessage) => new Promise<unknown>((resolve) => {
    let s = '';
    req.on('data', (d: Buffer) => { s += d.toString('utf8'); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve(null); } });
  });

  const middleware: Mw = (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const p = url.pathname;
    const m = req.method ?? 'GET';
    if (!p.startsWith('/api/') && !p.startsWith('/auth/')) return next();
    void (async () => {
      if (m === 'GET' && p === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(': connected\n\n');
        clients.add(res);
        const hb = setInterval(() => res.write(': hb\n\n'), 25_000);
        req.on('close', () => { clearInterval(hb); clients.delete(res); });
        return;
      }
      if (m === 'GET' && p === '/api/status') return send(res, 200, status());
      if (m === 'POST' && p === '/api/sync') { await new Promise((r) => setTimeout(r, 800)); return send(res, 200, status()); }
      if (m === 'GET' && p === '/api/editions') return send(res, 200, visible().map(fx.listItem));
      if (m === 'POST' && p === '/api/editions') {
        if (boot !== 'resolved') return err(res, 409, 'Bootstrap is not resolved', 'bootstrap_unresolved');
        if (active) return send(res, 409, { error: 'A build is already running', code: 'busy', buildId: active.id });
        return send(res, 202, { buildId: simulateBuild() });
      }
      const em = /^\/api\/editions\/(\d+)(\/sources(?:\/([^/]+))?|\/feedback)?$/.exec(p);
      if (m === 'GET' && em) {
        const v = views.get(Number(em[1]));
        if (!v) return err(res, 404, 'Edition not found', 'not_found');
        if (v.publishedAt <= now() - 72 * H) return err(res, 410, 'Edition expired', 'expired');
        if (!em[2]) return send(res, 200, v);
        if (em[2] === '/feedback') return send(res, 200, feedback.filter((f) => f.editionId === v.buildId));
        if (!em[3]) return send(res, 200, fx.sourceRows(v));
        const d = fx.sourceDetail(v, decodeURIComponent(em[3]));
        return d ? send(res, 200, d) : err(res, 404, 'Source not found', 'not_found');
      }
      // Vyřízeno: an item whose title contains "Faktura" ends partial (a read-only account); everything else is handled.
      const dl = /^\/api\/editions\/(\d+)\/done$/.exec(p);
      if (m === 'GET' && dl) return send(res, 200, [...dones.values()].filter((d) => d.editionId === Number(dl[1])));
      const dm = /^\/api\/done\/(\d+)\/([^/]+)$/.exec(p);
      if (dm && (m === 'POST' || m === 'DELETE')) {
        const editionId = Number(dm[1]);
        const itemId = decodeURIComponent(dm[2]);
        const key = `${editionId}/${itemId}`;
        const item = views.get(editionId)?.sections.flatMap((s) => s.items).find((i) => i.id === itemId);
        if (!item) return err(res, 404, 'item not found', 'not_found');
        const was = dones.get(key);
        if (m === 'DELETE') {
          dones.delete(key);
          emit({ type: 'done_changed', data: { editionId, itemId, status: 'undone' } });
          return send(res, 200, { ...(was ?? { editionId, itemId, createdAt: now(), sources: [] }), status: 'undone', updatedAt: now() });
        }
        const partial = !was && item.title.some((t) => t.t === 'text' && t.v.includes('Faktura'));
        const dto: DoneStateDto = { editionId, itemId, status: partial ? 'partial' : 'done', createdAt: was?.createdAt ?? now(), updatedAt: now(),
          sources: item.sources.map((x, i) => ({ ref: x.ref, account: x.account, gmailId: x.gmailId,
            archive: partial && i === 0 ? 'failed' : 'removed', restore: null,
            error: partial && i === 0 ? 'gmail.modify not granted' : null, errorCode: partial && i === 0 ? 'insufficient_scope' : null })) };
        dones.set(key, dto);
        emit({ type: 'done_changed', data: { editionId, itemId, status: dto.status } });
        return send(res, 200, dto);
      }
      if (m === 'GET' && p === '/api/saved') return send(res, 200, saved);
      const sm = /^\/api\/saved\/(\d+)\/([^/]+)(?:\/sources\/([^/]+))?$/.exec(p);
      if (sm) {
        const editionId = Number(sm[1]);
        const itemId = decodeURIComponent(sm[2]);
        const i = saved.findIndex((x) => x.editionId === editionId && x.itemId === itemId);
        if (m === 'GET' && sm[3]) {
          const ref = decodeURIComponent(sm[3]);
          const v = views.get(editionId);
          const d = v && i >= 0 && saved[i].item.sources.some((x) => x.ref === ref) ? fx.sourceDetail(v, ref) : null;
          return d ? send(res, 200, d) : err(res, 404, 'Source not found', 'not_found');
        }
        if (m === 'PUT') {
          if (i >= 0) return send(res, 200, saved[i]);
          const v = views.get(editionId);
          if (!v) return err(res, 404, 'Edition not found', 'not_found');
          if (v.publishedAt <= now() - 72 * H) return err(res, 410, 'Edition expired', 'expired');
          const item = v.sections.flatMap((x) => x.items).find((x) => x.id === itemId);
          if (!item) return err(res, 404, 'Item not found', 'not_found');
          const dto: SavedItemDto = { editionId, itemId, savedAt: now(), edition: { publishedAt: v.publishedAt, label: v.label, trigger: v.trigger }, item };
          saved.unshift(dto);
          emit({ type: 'saved_changed', data: { editionId, itemId, saved: true } });
          return send(res, 200, dto);
        }
        if (m === 'DELETE') {
          if (i >= 0) { saved.splice(i, 1); emit({ type: 'saved_changed', data: { editionId, itemId, saved: false } }); }
          if (url.searchParams.get('research') === 'delete') {
            const had = researches.delete(`${editionId}/${itemId}`);
            if (had) emit({ type: 'research_changed', data: { editionId, itemId, status: 'deleted' } });
            return send(res, 200, { removed: i >= 0, researchRemoved: had });
          }
          return send(res, 200, { removed: i >= 0 });
        }
      }
      const xm = /^\/api\/explain\/(\d+)\/([^/]+)$/.exec(p);
      if (xm) {
        const editionId = Number(xm[1]);
        const itemId = decodeURIComponent(xm[2]);
        const v = views.get(editionId);
        const item = v?.sections.flatMap((x) => x.items).find((x) => x.id === itemId);
        if (!v || !item) return err(res, 404, 'Item not found', 'not_found');
        const prefix = `${editionId}/${itemId}/`;
        if (m === 'GET') return send(res, 200, [...explanations.entries()].filter(([k]) => k.startsWith(prefix)).map(([, d]) => d));
        if (m === 'POST') {
          const b = (await readBody(req)) as { kind?: string; subject?: string } | null;
          const subject = b?.subject?.replace(/\s+/g, ' ').trim() ?? '';
          if ((b?.kind !== 'term' && b?.kind !== 'question') || !subject) return err(res, 400, 'invalid request', 'bad_request');
          if (b.kind === 'term' && !(item.terms ?? []).includes(subject)) return err(res, 400, 'not a term of the item', 'bad_request');
          const key = `${prefix}${b.kind}:${subject.toLocaleLowerCase('cs')}`;
          const have = explanations.get(key);
          if (have) return send(res, 200, have);
          await new Promise((r) => setTimeout(r, 1500));
          const d = fx.explanation(editionId, itemId, b.kind, subject, now(), ++explanationId);
          explanations.set(key, d);
          return send(res, 200, d);
        }
      }
      if (m === 'GET' && p === '/api/research') {
        return send(res, 200, [...researches.values()].map((r) => ({ editionId: r.editionId, itemId: r.itemId, status: r.status, turns: r.turns.length, updatedAt: now() })));
      }
      const rm = /^\/api\/research\/(\d+)\/([^/]+)(?:\/(questions|cancel|retry))?$/.exec(p);
      if (rm) {
        const editionId = Number(rm[1]);
        const itemId = decodeURIComponent(rm[2]);
        const key = `${editionId}/${itemId}`;
        const r = researches.get(key);
        const v = views.get(editionId);
        const item = v?.sections.flatMap((x) => x.items).find((x) => x.id === itemId);
        const title = item ? item.title.map((x) => (x.t === 'text' ? x.v : x.label)).join('') : 'Položka';
        if (m === 'GET' && !rm[3]) return r ? send(res, 200, r) : err(res, 404, 'no research', 'not_found');
        if (m === 'POST' && !rm[3]) {
          if (r) return send(res, 202, r);
          if (!v || !item) return err(res, 404, 'Item not found', 'not_found');
          if (!saved.some((x) => x.editionId === editionId && x.itemId === itemId)) {
            saved.unshift({ editionId, itemId, savedAt: now(), edition: { publishedAt: v.publishedAt, label: v.label, trigger: v.trigger }, item });
            emit({ type: 'saved_changed', data: { editionId, itemId, saved: true } });
          }
          const started = fx.research(editionId, itemId, title, now(), 'running');
          researches.set(key, started);
          finishLater(key, 6000, () => fx.research(editionId, itemId, title, now(), 'ok'));
          return send(res, 202, started);
        }
        if (!r) return err(res, 404, 'no research', 'not_found');
        const prev = r.turns.filter((t) => t.kind === 'followup' && t.status === 'ok').map((t) => ({ question: t.question!, source: t.questionSource! }));
        if (m === 'POST' && rm[3] === 'questions') {
          if (r.status === 'running') return err(res, 409, 'busy', 'busy');
          const b = (await readBody(req)) as { question?: string; source?: 'suggested' | 'custom' } | null;
          if (!b?.question || (b.source !== 'suggested' && b.source !== 'custom')) return err(res, 400, 'invalid question', 'bad_request');
          const q = { question: b.question, source: b.source };
          const running = fx.research(editionId, itemId, title, now(), 'ok', [...prev, { ...q, status: 'running' }]);
          researches.set(key, running);
          finishLater(key, 4000, () => fx.research(editionId, itemId, title, now(), 'ok', [...prev, q]));
          return send(res, 202, running);
        }
        if (m === 'POST' && rm[3] === 'cancel') {
          const cancelled = fx.research(editionId, itemId, title, now(), 'failed');
          cancelled.turns[0] = { ...cancelled.turns[0], status: 'cancelled', error: 'cancelled' };
          cancelled.status = 'cancelled';
          researches.set(key, cancelled);
          return send(res, 200, cancelled);
        }
        if (m === 'POST' && rm[3] === 'retry') {
          const again = fx.research(editionId, itemId, title, now(), 'running');
          researches.set(key, again);
          finishLater(key, 6000, () => fx.research(editionId, itemId, title, now(), 'ok'));
          return send(res, 202, again);
        }
      }
      if (p.startsWith('/api/policy')) {
        const b = (m === 'POST' || m === 'PUT' ? await readBody(req) : {}) as Record<string, unknown> | null;
        if (b === null) return err(res, 400, 'invalid JSON', 'bad_request');
        const changed = (what: 'analysis' | 'proposal' | 'version' | 'feedback') => emit({ type: 'policy_changed', data: { what } });
        try {
          if (m === 'GET' && p === '/api/policy') return send(res, 200, policy.overview());
          const vm = /^\/api\/policy\/versions\/(\d+)(\/revert)?$/.exec(p);
          if (vm && m === 'GET' && !vm[2]) return send(res, 200, policy.version(Number(vm[1])));
          if (vm && m === 'POST' && vm[2]) { const v = policy.revert(Number(vm[1])); changed('version'); return send(res, 200, v); }
          if (m === 'POST' && p === '/api/policy/analyze') {
            const r = policy.analyze();
            changed('analysis');
            setTimeout(() => { policy.finishAnalysis(); changed('analysis'); }, 5000);
            return send(res, 202, r);
          }
          const pm = /^\/api\/policy\/proposals\/(\d+)(?:\/(accept|unaccept|reject|rebase))?$/.exec(p);
          if (pm) {
            const id = Number(pm[1]);
            const out = m === 'PUT' && !pm[2] ? policy.edit(id, typeof b.text === 'string' ? b.text : '')
              : m === 'POST' && pm[2] === 'accept' ? policy.accept(id)
                : m === 'POST' && pm[2] === 'unaccept' ? policy.unaccept(id)
                  : m === 'POST' && pm[2] === 'reject' ? policy.reject(id, typeof b.reason === 'string' ? b.reason : undefined)
                    : m === 'POST' && pm[2] === 'rebase' ? policy.rebase(id) : null;
            if (out) { changed('proposal'); return send(res, 200, out); }
          }
          if (m === 'POST' && p === '/api/policy/apply') {
            const ids = Array.isArray(b.proposalIds) ? b.proposalIds.filter((x): x is number => Number.isInteger(x)) : [];
            if (ids.length === 0) return err(res, 400, 'no proposals', 'bad_request');
            const r = policy.apply(ids);
            if (r.applied) changed('version');
            return send(res, 200, r);
          }
          const fm = /^\/api\/policy\/feedback\/(\d+)\/(confirm|reopen)$/.exec(p);
          if (fm && m === 'POST') {
            const out = fm[2] === 'confirm' ? policy.confirmNoChange(Number(fm[1])) : policy.reopen(Number(fm[1]));
            changed('feedback');
            return send(res, 200, out);
          }
        } catch (e) {
          if (e instanceof MockPolicyError) return err(res, e.status, e.message, e.code);
          throw e;
        }
      }
      if (m === 'GET' && p === '/api/auth-messages') return send(res, 200, fx.authMessages(t0));
      // V0.2 'Příchozí pošta': stateful handled messages of the mock session.
      if (m === 'GET' && p === '/api/incoming') {
        const items = fx.incoming(t0).filter((x) => !doneMsgs.has(`${x.account}/${x.gmailId}`));
        return send(res, 200, { total: items.length, items });
      }
      if (m === 'GET' && p === '/api/done-messages') return send(res, 200, [...doneMsgs.values()]);
      const dmsg = /^\/api\/done-message\/([^/]+)\/([^/]+)$/.exec(p);
      if (dmsg && (m === 'POST' || m === 'DELETE')) {
        const account = decodeURIComponent(dmsg[1]); const gmailId = decodeURIComponent(dmsg[2]);
        const msg = fx.incoming(t0).find((x) => x.account === account && x.gmailId === gmailId);
        if (!msg) return err(res, 404, 'Not found', 'not_found');
        const state = { account, gmailId, status: m === 'POST' ? 'done' as const : 'undone' as const, createdAt: now(), updatedAt: now(),
          archive: 'removed' as const, restore: m === 'POST' ? null : 'restored' as const, error: null, errorCode: null };
        if (m === 'POST') doneMsgs.set(`${account}/${gmailId}`, { ...msg, ...state }); else doneMsgs.delete(`${account}/${gmailId}`);
        return send(res, 200, state);
      }
      const am = /^\/api\/auth-messages\/([^/]+)\/([^/]+)$/.exec(p);
      if (m === 'GET' && am) {
        const msg = fx.authMessages(t0).find((x) => x.account === decodeURIComponent(am[1]) && x.gmailId === decodeURIComponent(am[2]));
        return msg ? send(res, 200, fx.authDetail(msg)) : err(res, 404, 'Not found', 'not_found');
      }
      if (m === 'POST' && p === '/api/feedback') {
        const b = (await readBody(req)) as FeedbackInput | null;
        const ok = b && views.has(b.editionId) && (b.type === 'missing' ? !!b.sourceRef && !b.itemId : !!b.itemId && !b.sourceRef);
        if (!ok) return err(res, 400, 'Invalid feedback binding', 'bad_request');
        const id = feedback.length + 1;
        feedback.push({ ...b, id });
        return send(res, 200, { id });
      }
      if (m === 'GET' && p === '/api/bootstrap') return send(res, 200, fx.bootstrap(boot));
      if (m === 'POST' && p === '/api/bootstrap/scan') { boot = 'scanned'; return send(res, 200, fx.bootstrap(boot)); }
      if (m === 'POST' && p === '/api/bootstrap/boundary') { boot = 'resolved'; emit({ type: 'status', data: status() }); return send(res, 200, fx.bootstrap(boot)); }
      if (p.startsWith('/auth/')) { res.writeHead(302, { location: '/' }); res.end(); return; }
      return err(res, 404, 'Not found', 'not_found');
    })();
  };
  return { middleware, emit, status };
}

export function mockApi(): Plugin {
  const engine = createMockEngine({ bootstrap: (process.env.MOCK_BOOTSTRAP as BootstrapDto['status'] | undefined) ?? 'resolved' });
  return {
    name: 'remail-mock-api',
    configureServer(server) { server.middlewares.use(engine.middleware); },
    configurePreviewServer(server) { server.middlewares.use(engine.middleware); },
  };
}
