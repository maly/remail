import { join } from 'node:path';
import { createArtifactStore, type EngineArtifactStore } from '../src/artifacts.ts';
import { createBudget, type EngineBudget } from '../src/budget.ts';
import { FROZEN_MODELS } from '../src/config.ts';
import { openDb, type EngineDb } from '../src/db.ts';
import { createBuildService, type BuildHooks, type EngineBuildService } from '../src/edition/build.ts';
import { createDiag, type EngineDiag } from '../src/edition/diag.ts';
import { createFeedbackService } from '../src/edition/feedback.ts';
import { createSavedService } from '../src/edition/saved.ts';
import { createDoneService } from '../src/edition/done.ts';
import { createLinkFetcher, createLinkResolver, loadLinkKey } from '../src/edition/links.ts';
import { createUnsubscribeService, detectUnsubscribe, hasUnsubscribeRecord, recordUnsubscribe } from '../src/edition/unsubscribe.ts';
import { createQueries, type EngineQueries } from '../src/edition/queries.ts';
import { createEventBus } from '../src/events.ts';
import { recover } from '../src/instance.ts';
import { createPolicy } from '../src/models/policy.ts';
import { createRunner } from '../src/models/runner.ts';
import { createScheduler } from '../src/scheduler.ts';
import { createSyncService, type EngineSyncService } from '../src/sync/sync.ts';
import { createTextPipeline, type FullTextPipeline } from '../src/text/pipeline.ts';
import type {
  Db, DoneService, EventBus, FeedbackService, LinkResolver, ModelRunner, SavedService, UnsubscribeService, OutputItem, Scheduler, SectionKey, ServerEvent,
} from '../src/types.ts';
import { createJevWorker } from '../src/work/jevWorker.ts';
import type { FocusWorker } from '../src/work/loop.ts';
import { createPreprocessor, type Preprocessor } from '../src/work/preprocess.ts';
import { createSegWorker } from '../src/work/segWorker.ts';
import { FakeClock } from './fakes/fakeClock.ts';
import { FakeGmail, type FakeMessage } from './fakes/fakeGmail.ts';
import { FakeJev } from './fakes/fakeJev.ts';
import { FakeOpenRouter, type Scripted } from './fakes/fakeOpenRouter.ts';
import { defer, tempDir } from './fakes/tmp.ts';

// WP5 test harness: the real WP1–WP5 services over a temporary ENGINE_DATA_DIR with fake Gmail, OpenRouter, Jev and
// clock. Nothing touches the network. restart() simulates a process crash: the old connection becomes unusable
// (every call throws), a new one is opened on the same file and recovery runs with a new boot id.

export const A = 'a@example.test';
export const B = 'b@example.test';
export const ACTIVATION = Date.parse('2026-11-16T06:00:00Z');
export const USD = 1_000_000;
export const at = (iso: string) => Date.parse(iso);

export class Crash extends Error {
  constructor() {
    super('simulated crash');
    this.name = 'Crash';
  }
}

// A Db whose every call throws after crash(); a crash inside a transaction rolls it back like a dead process would.
function crashable(inner: EngineDb): { db: Db; crash(): void; dead(): boolean } {
  let dead = false;
  const guard = () => {
    if (dead) throw new Crash();
  };
  const db: Db = {
    tx(fn) {
      guard();
      return inner.tx(() => {
        const r = fn();
        guard();
        return r;
      });
    },
    get(sql, ...p) { guard(); return inner.get(sql, ...p); },
    all(sql, ...p) { guard(); return inner.all(sql, ...p); },
    run(sql, ...p) { guard(); return inner.run(sql, ...p); },
    close() { inner.close(); },
  };
  return { db, crash: () => { dead = true; }, dead: () => dead };
}

export interface EnvOptions {
  start?: string;
  accounts?: string[];
  resolved?: boolean;
  config?: Partial<{ buildTimeoutS: number; buildSyncTimeoutS: number; editorInputTokenLimit: number; editionTtlH: number;
    authWindowH: number; catchupMin: number; capUsd: number; targetUsd: number }>;
  hooks?: BuildHooks;
  // Wire the preprocessing wait (korekce po vydání č. 1) into builds and rebuilds; off by default so that build tests
  // without scripted Jev answers keep freezing right after the snapshot.
  preprocess?: { build?: boolean; diag?: boolean };
  preprocessWaitS?: number;
  // Read the originals for links of the HTML parts in builds and rebuilds (korekce odkazů); off by default so that the
  // Gmail call counts of the other tests stay unchanged.
  links?: boolean;
}

export interface Services {
  raw: EngineDb;
  db: Db;
  bootId: string;
  crash(): void;
  budget: EngineBudget;
  artifacts: EngineArtifactStore;
  events: EventBus;
  seen: ServerEvent[];
  sync: EngineSyncService;
  runner: ModelRunner;
  builds: EngineBuildService;
  scheduler: Scheduler;
  queries: EngineQueries;
  feedback: FeedbackService;
  saved: SavedService;
  done: DoneService;
  links: LinkResolver;
  unsubscribe: UnsubscribeService;
  diag: EngineDiag;
  jevWorker: FocusWorker;
  segWorker: FocusWorker;
  preprocess: Preprocessor;
  errors: unknown[];
}

export function createEnv(dir: string, o: EnvOptions = {}) {
  const clock = new FakeClock(o.start ?? '2026-11-26T08:00:00Z');
  const gmail = new FakeGmail(o.accounts ?? [A, B]);
  const or = new FakeOpenRouter(clock);
  const jev = new FakeJev();
  const pipeline: FullTextPipeline = createTextPipeline();
  const cfg = {
    buildTimeoutS: 600, buildSyncTimeoutS: 90, editorInputTokenLimit: 900_000, editionTtlH: 72, authWindowH: 24,
    catchupMin: 180, capUsd: 5, targetUsd: 2, ...o.config,
  };
  let hooks: BuildHooks = o.hooks ?? {};
  let boots = 0;

  function compose(): Services {
    const raw = openDb(join(dir, 'engine.db'));
    const c = crashable(raw);
    const db = c.db;
    const bootId = `boot-${++boots}`;
    recover(raw, bootId, clock.now());
    const errors: unknown[] = [];
    const onError = (e: unknown) => { errors.push(e); };
    const budget = createBudget({ db, clock, bootId, capMicro: cfg.capUsd * USD, targetMicro: cfg.targetUsd * USD });
    const artifacts = createArtifactStore(join(dir, 'artifacts'));
    const events = createEventBus();
    const seen: ServerEvent[] = [];
    events.on((e) => seen.push(e));
    const linkKey = loadLinkKey(dir);
    const sync = createSyncService({ db, gmail, clock, linkKey });
    const policy = createPolicy({ port: or, clock, models: FROZEN_MODELS });
    const runner = createRunner({
      db, clock, bootId, budget, artifacts, openRouter: or, policy, jev,
      config: { models: FROZEN_MODELS, jevReserveUsdPerMTok: 0.5, jevPriceUsdPerMTok: null },
    });
    const jevWorker = createJevWorker({ db, clock, runner, pipeline, events, enabled: true, authWindowH: cfg.authWindowH, onError });
    const segWorker = createSegWorker({
      db, clock, runner, pipeline, model: FROZEN_MODELS.segmenter, schema: pipeline.frozen.segmentSchema, timeoutMs: 60_000, onError,
    });
    const preprocess = createPreprocessor({ db, clock, pipeline, jevWorker, segWorker, jevEnabled: true });
    const waitS = o.preprocessWaitS ?? 120;
    const links = o.links ? { fetcher: createLinkFetcher({ gmail, clock, onError, onFull: (r, full) => {
      if (!hasUnsubscribeRecord(db, r.seq)) recordUnsubscribe(db, r.seq, detectUnsubscribe(linkKey, full), clock.now());
    } }), key: linkKey } : undefined;
    const builds = createBuildService({
      db, clock, bootId, artifacts, events, sync, runner, pipeline, editorSchema: pipeline.frozen.editorSchema,
      editorModel: FROZEN_MODELS.editor, config: { ...cfg, preprocessWaitS: waitS }, ...(o.preprocess?.build ? { preprocess } : {}),
      ...(links ? { links } : {}), hooks: {
        beforeTx: (id) => hooks.beforeTx?.(id), inTx: (id) => hooks.inTx?.(id), afterCommit: (id) => hooks.afterCommit?.(id),
        afterPhase: (id, p) => hooks.afterPhase?.(id, p),
      }, onError,
    });
    const scheduler = createScheduler({ db, clock, builds, catchupMin: cfg.catchupMin, events, editionTtlH: cfg.editionTtlH, onError });
    const queries = createQueries({
      db, clock, artifacts, budget, pipeline, nextSlot: () => scheduler.nextSlot(), nextRetry: () => scheduler.nextRetry(),
      config: { editionTtlH: cfg.editionTtlH, authWindowH: cfg.authWindowH, jevEnabled: true },
    });
    const feedback = createFeedbackService({ db, clock, queries });
    const saved = createSavedService({ db, clock, artifacts, events, queries });
    const done = createDoneService({ db, clock, events, gmail, inbox: gmail.inbox, queries });
    done.recover();
    const linkResolver = createLinkResolver({ db, clock, artifacts, gmail, key: linkKey, config: { editionTtlH: cfg.editionTtlH } });
    const unsubscribe = createUnsubscribeService({ db, clock, queries, gmail, key: linkKey });
    const diag = createDiag({
      db, clock, artifacts, runner, editorSchema: pipeline.frozen.editorSchema, timeoutS: cfg.buildTimeoutS,
      pipeline, editorModel: FROZEN_MODELS.editor, editorInputTokenLimit: cfg.editorInputTokenLimit,
      ...(o.preprocess?.diag ? { preprocess } : {}), preprocessWaitS: waitS, ...(links ? { links } : {}),
    });
    return { raw, db, bootId, crash: c.crash, budget, artifacts, events, seen, sync, runner, builds, scheduler, queries, feedback, saved, done,
      links: linkResolver, unsubscribe, diag, jevWorker, segWorker, preprocess, errors };
  }

  let s = compose();
  if (o.resolved !== false) resolveBootstrap(s.db, clock.now());

  const env = {
    dir, clock, gmail, or, jev, pipeline, cfg,
    get s() { return s; },
    setHooks(h: BuildHooks) { hooks = h; },
    // Simulated crash + restart (new connection, recovery, new boot id). Pending promises of the old instance fail.
    restart(): Services {
      s.crash();
      s.raw.close();
      s = compose();
      return s;
    },
    close() {
      try { s.raw.close(); } catch { /* already closed */ }
    },
    deliver(account: string, m: FakeMessage) { gmail.deliver(account, m); },
    async run(kind: 'adhoc' | 'scheduled' = 'adhoc') {
      const r = s.builds.trigger(kind, kind === 'scheduled' ? clock.now() : undefined);
      await s.builds.whenIdle();
      return r;
    },
    states(): Record<string, string> {
      return Object.fromEntries(s.db.all<{ k: string; state: string }>(
        "SELECT account || '/' || gmail_id AS k, state FROM messages ORDER BY k").map((r) => [r.k, r.state]));
    },
    pending(): string[] {
      return s.db.all<{ k: string }>("SELECT account || '/' || gmail_id AS k FROM messages WHERE state = 'pending' ORDER BY k").map((r) => r.k);
    },
    build(id: number) {
      return s.db.get<Record<string, unknown> & { status: string; fail_reason: string | null; phase: string; snapshot_count: number | null;
        incomplete: number; unavailable_count: number | null; fail_detail: string | null; timings_json: string | null }>(
        'SELECT * FROM builds WHERE id = ?', id)!;
    },
    snapshot(id: number): string[] {
      return s.db.all<{ k: string }>(
        `SELECT m.account || '/' || m.gmail_id AS k FROM build_messages b JOIN messages m ON m.seq = b.message_seq
          WHERE b.build_id = ? ORDER BY b.ref_n`, id).map((r) => r.k);
    },
    editorCalls(): number {
      return or.bodies.filter((b) => (b.response_format as { json_schema?: { name?: string } }).json_schema?.name === 'edition').length;
    },
  };
  return env;
}

export type Env = ReturnType<typeof createEnv>;

export function testEngine(t: { after(fn: () => void): void }, o: EnvOptions = {}): Env {
  const dir = tempDir(t);
  const env = createEnv(dir, o);
  defer(t, () => env.close());
  return env;
}

export function resolveBootstrap(db: Db, now: number): void {
  db.run(
    `INSERT OR REPLACE INTO bootstrap (id, status, activation_from, t20_sources_json, scanned_at, boundary, boundary_counts_json, resolved_at)
     VALUES (1, 'resolved', ?, '[]', ?, ?, '{}', ?)`, ACTIVATION, now, ACTIVATION, now,
  );
}

// ── editor output helpers ──

export function item(title: string, sources: string[], o: Partial<OutputItem> = {}): OutputItem {
  return { title, summary: o.summary ?? `Shrnutí: ${title}`, detail: o.detail ?? '', sources, links: o.links ?? [],
    ...(o.terms !== undefined ? { terms: o.terms } : {}) };
}

export function edition(parts: Partial<Record<SectionKey, OutputItem[]>> = {}): string {
  return JSON.stringify({ rubriky: { stalo_se: parts.stalo_se ?? [], potrebuje: parts.potrebuje ?? [], zajimave: parts.zajimave ?? [], dalsi: parts.dalsi ?? [] } });
}

// Large output budget: the editor reserves ~56 000 µUSD for max_tokens; the default usage settles far below.
export function editorReply(content: string, extra: Scripted = {}): Scripted {
  return { content, ...extra };
}

export const flush = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
