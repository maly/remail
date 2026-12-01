import express, { type Request, type Response, type Router } from 'express';
import { techError } from '../../../src/util.js';
import { EngineError } from '../errors.ts';
import type { EngineDiag } from '../edition/diag.ts';
import type { EngineQueries } from '../edition/queries.ts';
import type {
  BootstrapService, BuildService, DoneService, ExplanationService, FeedbackInput, FeedbackService, LinkResolver, PolicyService,
  ResearchService, SavedService, UnsubscribeService,
} from '../types.ts';
import type { SseHub } from './sse.ts';

// REST routes of the engine (architecture §12). Every handler is synchronous or returns a promise; Express 5 forwards
// thrown errors to the error handler in server.ts, which maps EngineError to its HTTP status and `{ error, code }`.

export interface OAuthPort {
  readonly configured: boolean;
  authUrl(loginHint?: string): string;
  handleCallback(q: { state?: string; code?: string; error?: string }): Promise<string>;  // → connected account
}

export interface RouteDeps {
  queries: EngineQueries;
  builds: Pick<BuildService, 'trigger'>;
  feedback: FeedbackService;
  saved: SavedService;
  links?: LinkResolver;                     // verified opening of a link of the HTML part (korekce odkazů)
  unsubscribe?: UnsubscribeService;         // V0.2 "Odhlášení newsletteru": offer (DB) and verified target (on a click)
  research?: ResearchService & { diag?(limit?: number): unknown[] };   // V0.2 "Zjisti víc"
  explain?: ExplanationService;             // V0.2 "Vysvětli"
  done?: DoneService;                       // V0.2 "Vyřízeno": the only Gmail mutations (INBOX off / on), only on a click
  policy?: PolicyService;                   // V0.2 "Kalibrace redakce": analysis of feedback, proposals, policy versions
  bootstrap: BootstrapService;
  diag: EngineDiag;
  oauth: OAuthPort | null;
  sync?: { runNow(): Promise<void> };       // manual sync pass ("Synchronizovat teď"); Gmail stays read-only (GET)
  onAccountConnected?(account: string): void;
  onStateChanged?(): void;                  // e.g. re-publish the status after a bootstrap step
}

const bad = (m: string) => new EngineError('bad_request', m);

// Positive integer path id; anything else is a non-existent resource.
function idParam(req: Request, name = 'id'): number {
  const raw = req.params[name];
  if (typeof raw !== 'string' || !/^[1-9][0-9]{0,14}$/.test(raw)) throw new EngineError('not_found', 'not found');
  return Number(raw);
}

function body(req: Request): Record<string, unknown> {
  const b = req.body as unknown;
  if (b === undefined || b === null) return {};
  if (typeof b !== 'object' || Array.isArray(b)) throw bad('JSON object expected');
  return b as Record<string, unknown>;
}

const optStr = (v: unknown, what: string): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw bad(`invalid ${what}`);
  return v;
};

function intQuery(req: Request, name: string): number | undefined {
  const v = req.query[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !/^[0-9]{1,6}$/.test(v)) throw bad(`invalid ${name}`);
  return Number(v);
}

export function apiRouter(d: RouteDeps, hub: SseHub): Router {
  const r = express.Router();
  const changed = () => d.onStateChanged?.();

  r.get('/status', (_req, res) => { res.json(d.queries.status()); });

  // Manual sync: joins a pass already running, responds when it ends with the fresh status. Errors of single accounts
  // are part of the status (accounts[].status), never of the response.
  r.post('/sync', async (req, res) => {
    if (Object.keys(body(req)).length) throw bad('no parameters expected');
    if (!d.sync) throw new EngineError('not_found', 'not found');
    await d.sync.runNow();
    changed();
    res.json(d.queries.status());
  });

  // ── editions ──
  r.get('/editions', (_req, res) => { res.json(d.queries.list()); });
  r.post('/editions', (_req, res) => {
    const t = d.builds.trigger('adhoc');
    if (t.started) {
      res.status(202).json({ buildId: t.buildId });
    } else if (t.code === 'busy') {
      res.status(409).json({ error: 'a build is already running', code: 'busy', buildId: t.buildId });
    } else {
      res.status(409).json({ error: 'bootstrap is not resolved', code: 'bootstrap_unresolved' });
    }
  });
  r.get('/editions/:id', (req, res) => { res.json(d.queries.view(idParam(req))); });
  r.get('/editions/:id/sources', (req, res) => { res.json(d.queries.sources(idParam(req))); });
  r.get('/editions/:id/sources/:ref', (req, res) => { res.json(d.queries.source(idParam(req), String(req.params.ref))); });
  r.get('/editions/:id/feedback', (req, res) => {
    const id = idParam(req);
    d.queries.view(id);                     // 404 / 410 like the edition itself
    res.json(d.feedback.list(id));
  });

  // ── feedback ──
  r.post('/feedback', (req, res) => {
    const b = body(req);
    const input: FeedbackInput = {
      editionId: b.editionId as number,
      type: b.type as FeedbackInput['type'],
      itemId: optStr(b.itemId, 'itemId'),
      sourceRef: optStr(b.sourceRef, 'sourceRef'),
      comment: optStr(b.comment, 'comment'),
    };
    res.status(201).json(d.feedback.add(input));
  });

  // ── Uloženo na později: saved editorial items (idempotent PUT / DELETE; sources of a saved item survive edition expiry) ──
  // DELETE with ?research=delete also deletes the item's research incl. its conversation (explicitly confirmed in the UI).
  r.get('/saved', (_req, res) => { res.json(d.saved.list()); });
  r.put('/saved/:id/:itemId', (req, res) => { res.json(d.saved.save(idParam(req), String(req.params.itemId))); });
  r.delete('/saved/:id/:itemId', async (req, res) => {
    const id = idParam(req);
    const itemId = String(req.params.itemId);
    const mode = req.query.research;
    if (mode !== undefined && mode !== 'delete' && mode !== 'keep') throw bad('invalid research');
    const out = d.saved.remove(id, itemId);
    if (mode !== 'delete') {
      res.json(out);
      return;
    }
    const research = d.research ? await d.research.remove(id, itemId) : { removed: false };
    res.json({ ...out, researchRemoved: research.removed });
  });
  r.get('/saved/:id/:itemId/sources/:ref', (req, res) => {
    res.json(d.saved.source(idParam(req), String(req.params.itemId), String(req.params.ref)));
  });

  // ── Zjisti víc: research of an item (V0.2); every request on an explicit click, nothing automatic ──
  const research = () => {
    if (!d.research) throw new EngineError('not_found', 'not found');
    return d.research;
  };
  const item = (req: Request) => [idParam(req), String(req.params.itemId)] as const;
  r.get('/research', (_req, res) => { res.json(research().list()); });
  r.get('/research/:id/:itemId', (req, res) => { res.json(research().get(...item(req))); });
  r.post('/research/:id/:itemId', (req, res) => {
    if (Object.keys(body(req)).length) throw bad('no parameters expected');
    res.status(202).json(research().start(...item(req)));
  });
  r.post('/research/:id/:itemId/questions', (req, res) => {
    const b = body(req);
    const question = optStr(b.question, 'question');
    if (!question) throw bad('question required');
    if (b.source !== 'suggested' && b.source !== 'custom') throw bad('invalid source');
    res.status(202).json(research().ask(...item(req), question, b.source));
  });
  r.post('/research/:id/:itemId/cancel', (req, res) => { res.json(research().cancel(...item(req))); });
  r.post('/research/:id/:itemId/retry', (req, res) => { res.status(202).json(research().retry(...item(req))); });
  r.delete('/research/:id/:itemId', async (req, res) => { res.json(await research().remove(...item(req))); });

  // ── Vysvětli: explanations of an item's terms and answers to the reader's questions (V0.2), only on a click ──
  // GET only reads; POST { kind: 'term' | 'question', subject } returns a stored answer without a model call, otherwise
  // generates it (the request waits for the answer). It never saves the item.
  const explain = () => {
    if (!d.explain) throw new EngineError('not_found', 'not found');
    return d.explain;
  };
  r.get('/explain/:id/:itemId', (req, res) => { res.json(explain().list(...item(req))); });
  r.post('/explain/:id/:itemId', async (req, res) => {
    const b = body(req);
    for (const k of Object.keys(b)) if (k !== 'kind' && k !== 'subject') throw bad(`unexpected ${k}`);
    if (b.kind !== 'term' && b.kind !== 'question') throw bad('invalid kind');
    const subject = optStr(b.subject, 'subject');
    if (!subject) throw bad('subject required');
    res.json(await explain().explain(...item(req), b.kind, subject));
  });

  // ── Vyřízeno (V0.2): the reader marks an item handled → its source messages leave the Gmail Inbox ──
  // GET lists the active operations of a visible edition (no Gmail call). POST marks the item, or finishes a partial
  // operation; DELETE reverts it (INBOX back only where this operation removed it). Both take no parameters.
  const done = () => {
    if (!d.done) throw new EngineError('not_found', 'not found');
    return d.done;
  };
  r.get('/editions/:id/done', (req, res) => {
    const id = idParam(req);
    d.queries.view(id);                     // 404 / 410 like the edition itself
    res.json(done().list(id));
  });
  r.post('/done/:id/:itemId', async (req, res) => {
    if (Object.keys(body(req)).length) throw bad('no parameters expected');
    res.json(await done().mark(...item(req)));
  });
  r.delete('/done/:id/:itemId', async (req, res) => { res.json(await done().undo(...item(req))); });

  // ── Příchozí pošta (V0.2): messages in no edition yet, and handling one message on its own ──
  // Lists come from the DB (masked subject and sender, no Gmail call); POST / DELETE answer with the state only.
  r.get('/incoming', (_req, res) => { res.json(d.queries.incoming()); });
  r.get('/done-messages', (_req, res) => { res.json(d.queries.doneMessages()); });
  const message = (req: Request): [string, string] => [String(req.params.account), String(req.params.gmailId)];
  r.post('/done-message/:account/:gmailId', async (req, res) => {
    if (Object.keys(body(req)).length) throw bad('no parameters expected');
    res.json(await done().markMessage(...message(req)));
  });
  r.delete('/done-message/:account/:gmailId', async (req, res) => { res.json(await done().undoMessage(...message(req))); });

  // ── Kalibrace redakce (V0.2): editorial policy (profile and prompt versions), analysis of feedback, proposals ──
  // Reads never call a model. Every mutation is an explicit click of the reader (Origin + JSON guards of the server);
  // the analysis runs in the background (202) and SSE policy_changed invalidates the overview.
  const policy = () => {
    if (!d.policy) throw new EngineError('not_found', 'not found');
    return d.policy;
  };
  const noParams = (req: Request) => {
    if (Object.keys(body(req)).length) throw bad('no parameters expected');
  };
  r.get('/policy', (_req, res) => { res.json(policy().overview()); });
  r.get('/policy/versions/:id', (req, res) => { res.json(policy().version(idParam(req))); });
  r.post('/policy/versions/:id/revert', (req, res) => {
    noParams(req);
    res.json(policy().revert(idParam(req)));
  });
  r.post('/policy/analyze', (req, res) => {
    noParams(req);
    res.status(202).json(policy().analyze());
  });
  for (const action of ['accept', 'unaccept', 'rebase'] as const) {
    r.post(`/policy/proposals/:id/${action}`, (req, res) => {
      noParams(req);
      res.json(policy()[action](idParam(req)));
    });
  }
  r.post('/policy/proposals/:id/reject', (req, res) => {
    const b = body(req);
    for (const k of Object.keys(b)) if (k !== 'reason') throw bad(`unexpected ${k}`);
    res.json(policy().reject(idParam(req), optStr(b.reason, 'reason')));
  });
  r.put('/policy/proposals/:id', (req, res) => {
    const b = body(req);
    for (const k of Object.keys(b)) if (k !== 'text') throw bad(`unexpected ${k}`);
    if (typeof b.text !== 'string') throw bad('text required');
    res.json(policy().edit(idParam(req), b.text));
  });
  r.post('/policy/apply', (req, res) => {
    const b = body(req);
    for (const k of Object.keys(b)) if (k !== 'proposalIds') throw bad(`unexpected ${k}`);
    const ids = b.proposalIds;
    if (!Array.isArray(ids) || !ids.length || !ids.every((x) => typeof x === 'number' && Number.isInteger(x) && x > 0)) {
      throw bad('invalid proposalIds');
    }
    res.json(policy().apply(ids as number[]));
  });
  r.post('/policy/feedback/:id/confirm', (req, res) => {
    noParams(req);
    res.json(policy().confirmNoChange(idParam(req)));
  });
  r.post('/policy/feedback/:id/reopen', (req, res) => {
    noParams(req);
    res.json(policy().reopen(idParam(req)));
  });

  // ── opening a link on the reader's explicit request: POST (Origin + JSON guards), never cached ──
  // The target is not stored for links of the HTML part: the original is read from Gmail again and verified by HMAC.
  r.post('/links/resolve', async (req, res) => {
    if (!d.links) throw new EngineError('not_found', 'not found');
    const b = body(req);
    const editionId = b.editionId;
    if (typeof editionId !== 'number' || !Number.isInteger(editionId) || editionId <= 0) throw bad('invalid editionId');
    const ref = optStr(b.ref, 'ref');
    if (!ref) throw bad('invalid ref');
    res.set('Cache-Control', 'no-store, max-age=0');
    res.json(await d.links.resolve(editionId, ref, optStr(b.itemId, 'itemId')));
  });

  // ── V0.2 "Odhlášení newsletteru": the newsletters of an item with an unsubscribe link (no Gmail call), and the verified
  // target on the reader's click (the original is read again; the server never opens the target) ──
  const unsubscribe = () => {
    if (!d.unsubscribe) throw new EngineError('not_found', 'not found');
    return d.unsubscribe;
  };
  r.get('/unsubscribe/:id/:itemId', (req, res) => { res.json(unsubscribe().options(...item(req))); });
  r.post('/unsubscribe/:id/:itemId', async (req, res) => {
    const ref = optStr(body(req).ref, 'ref');
    if (!ref) throw bad('invalid ref');
    res.set('Cache-Control', 'no-store, max-age=0');
    res.json(await unsubscribe().resolve(...item(req), ref));
  });

  // ── authentication messages: list without codes, detail with codes (never cached) ──
  r.get('/auth-messages', (_req, res) => { res.json(d.queries.authMessages()); });
  r.get('/auth-messages/:account/:gmailId', (req, res) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    res.json(d.queries.authDetail(String(req.params.account), String(req.params.gmailId)));
  });

  // ── bootstrap: explicit user steps only ──
  r.get('/bootstrap', (_req, res) => { res.json(d.bootstrap.status()); });
  r.post('/bootstrap/scan', async (_req, res) => {
    const dto = await d.bootstrap.scan();
    changed();
    res.json(dto);
  });
  r.post('/bootstrap/boundary', (req, res) => {
    const b = body(req);
    const boundary = typeof b.boundary === 'string' ? Date.parse(b.boundary) : b.boundary;
    if (typeof boundary !== 'number' || !Number.isFinite(boundary)) throw bad('invalid boundary');
    if (typeof b.reportSha256 !== 'string' || !b.reportSha256) throw bad('reportSha256 required');
    const dto = d.bootstrap.resolve(boundary, b.reportSha256);
    changed();
    res.json(dto);
  });

  // ── SSE ──
  r.get('/events', (_req, res) => { hub.attach(res); });

  // ── diagnostics: loopback only like everything else, not linked from the user UI ──
  r.get('/diag/builds', (req, res) => { res.json(d.diag.builds(intQuery(req, 'limit'))); });
  r.get('/diag/builds/:id', (req, res) => { res.json(d.diag.build(idParam(req))); });
  r.get('/diag/calls', (req, res) => { res.json(d.diag.calls(intQuery(req, 'limit'))); });
  r.get('/diag/costs', (req, res) => { res.json(d.diag.costs(intQuery(req, 'days'))); });
  r.get('/diag/research', (req, res) => { res.json(research().diag?.(intQuery(req, 'limit')) ?? []); });
  r.post('/diag/builds/:id/replay', (req, res) => { res.json(d.diag.replay(idParam(req))); });
  r.post('/diag/builds/:id/rerun', async (req, res) => {
    const id = idParam(req);
    const b = body(req);
    const override: { model?: string; effort?: string; maxTokens?: number } = {};
    for (const [k, v] of Object.entries(b)) {
      if (k === 'model' || k === 'effort') override[k] = optStr(v, k);
      else if (k === 'maxTokens') override.maxTokens = v as number;
      else throw bad(`override ${k} not allowed`);
    }
    res.json(await d.diag.rerun(id, override));
  });
  // Diagnostic rebuild (korekce po vydání č. 1): the build's snapshot with today's preprocessing, prompt and profile; paid.
  r.post('/diag/builds/:id/rebuild', async (req, res) => {
    const id = idParam(req);
    if (Object.keys(body(req)).length) throw bad('rebuild takes no parameters');
    res.json(await d.diag.rebuild(id));
  });

  r.use((_req, res) => { res.status(404).json({ error: 'not found', code: 'not_found' }); });
  return r;
}

// OAuth (authorization-code flow with a single-use state, src/gmail.js). The redirect URI points at the engine port
// and must be registered in the Google Console.
export function authRouter(d: Pick<RouteDeps, 'oauth' | 'onAccountConnected'>): Router {
  const r = express.Router();
  const q = (req: Request, k: string) => (typeof req.query[k] === 'string' ? req.query[k] as string : undefined);

  r.get('/google', (req: Request, res: Response) => {
    if (!d.oauth?.configured) {
      res.status(500).type('text').send('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET nejsou nastavené (viz README).');
      return;
    }
    res.redirect(d.oauth.authUrl(q(req, 'hint')));
  });

  r.get('/google/callback', async (req: Request, res: Response) => {
    if (!d.oauth?.configured) {
      res.status(500).type('text').send('OAuth není nakonfigurované.');
      return;
    }
    try {
      const account = await d.oauth.handleCallback({ state: q(req, 'state'), code: q(req, 'code'), error: q(req, 'error') });
      d.onAccountConnected?.(account);
      res.redirect(303, '/');
    } catch (e) {
      // Raw Gaxios errors carry the Authorization header: only technical facts leave the server.
      const msg = e instanceof Error && !(e as { response?: unknown }).response ? e.message : techError(e);
      res.status(400).type('text').send(`Autorizace selhala: ${String(msg).slice(0, 200)}`);
    }
  });
  return r;
}
