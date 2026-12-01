import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { techError } from '../../src/util.js';
import { createApiServer, type ApiServer } from './api/server.ts';
import type { OAuthPort } from './api/routes.ts';
import { createArtifactStore, type EngineArtifactStore } from './artifacts.ts';
import { createBootstrapService } from './bootstrap/bootstrap.ts';
import { createBudget, type EngineBudget } from './budget.ts';
import { systemClock } from './clock.ts';
import type { EngineConfig } from './config.ts';
import { openDb, type EngineDb } from './db.ts';
import { createBuildService, type EngineBuildService } from './edition/build.ts';
import { createDiag, type EngineDiag } from './edition/diag.ts';
import { createFeedbackService } from './edition/feedback.ts';
import { createQueries, type EngineQueries } from './edition/queries.ts';
import { createSavedService } from './edition/saved.ts';
import { createDoneService } from './edition/done.ts';
import { createLinkFetcher, createLinkResolver, loadLinkKey } from './edition/links.ts';
import { createUnsubscribeService, detectUnsubscribe, hasUnsubscribeRecord, recordUnsubscribe } from './edition/unsubscribe.ts';
import { numberPublishedItems } from './edition/items.ts';
import { EngineError } from './errors.ts';
import { createEventBus } from './events.ts';
import { createEngineGmail } from './gmail/port.ts';
import { createInstance, ownsDb, type Instance } from './instance.ts';
import { createJevPort } from './models/jev.ts';
import { createOpenRouter } from './models/openrouter.ts';
import { createPolicy } from './models/policy.ts';
import { createRunner } from './models/runner.ts';
import { createScheduler } from './scheduler.ts';
import { createSyncPoller, createSyncService, type EngineSyncService, type SyncPoller } from './sync/sync.ts';
import { createTextPipeline, type FullTextPipeline } from './text/pipeline.ts';
import type {
  AccountSyncResult, BootstrapService, Clock, DoneService, EventBus, FeedbackService, GmailInboxPort, GmailPort, JevPort, ModelRunner, OpenRouterPort, SavedService, Scheduler, SyncService, Worker,
} from './types.ts';
import { createJevWorker } from './work/jevWorker.ts';
import type { LoopWorker } from './work/loop.ts';
import { createPreprocessor } from './work/preprocess.ts';
import { createSegWorker } from './work/segWorker.ts';
import { createClaudeAgent, type ResearchAgentPort } from './research/agent.ts';
import { createResearchService, type EngineResearchService } from './research/service.ts';
import { createExplanationService, type EngineExplanationService } from './explain/service.ts';
import { createPolicyService, type EnginePolicyService } from './policy/service.ts';

// Composition root of ReMail Engine 0.1 (architecture §8.6, §15.3 WP6). Order:
//   config → DB → single-instance guard + recovery (may wait 35 s or refuse with 'conflict') → services
//   → (start) scheduler, sync poller, workers, API.
// Ports (Gmail, OpenRouter, Jev, clock) are injectable so the same composition boots offline in tests.

const readOnlyInbox = async (): Promise<void> => {
  throw new EngineError('unavailable', 'inbox write not configured');
};

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// Loads <repo>/.env.engine (or ENGINE_ENV_FILE) into process.env without overriding variables already set.
export function loadEngineEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const file = env.ENGINE_ENV_FILE ? resolve(env.ENGINE_ENV_FILE) : resolve(REPO_ROOT, '.env.engine');
  if (!existsSync(file)) return null;
  process.loadEnvFile(file);
  return file;
}

export interface ComposeOverrides {
  clock?: Clock;
  gmail?: { port: GmailPort; oauth: OAuthPort | null; inbox?: GmailInboxPort };
  openRouter?: OpenRouterPort;
  jev?: JevPort | null;
  researchAgent?: ResearchAgentPort;       // V0.2 "Zjisti víc"; default: the claude CLI
  webDir?: string | null;
  log?(line: string): void;
  bootId?: string;
}

export interface Engine {
  readonly config: EngineConfig;
  readonly db: EngineDb;
  readonly clock: Clock;
  readonly instance: Instance;
  readonly artifacts: EngineArtifactStore;
  readonly budget: EngineBudget;
  readonly events: EventBus;
  readonly gmail: GmailPort;
  readonly oauth: OAuthPort | null;
  readonly sync: EngineSyncService;
  readonly poller: SyncPoller;
  readonly pipeline: FullTextPipeline;
  readonly runner: ModelRunner;
  readonly bootstrap: BootstrapService;
  readonly diag: EngineDiag;
  readonly builds: EngineBuildService;
  readonly scheduler: Scheduler;
  readonly queries: EngineQueries;
  readonly feedback: FeedbackService;
  readonly saved: SavedService;
  readonly done: DoneService;
  readonly research: EngineResearchService;
  readonly explain: EngineExplanationService;
  readonly policy: EnginePolicyService;    // V0.2 "Kalibrace redakce"
  readonly jevWorker: LoopWorker;
  readonly segWorker: LoopWorker;
  readonly recovered: { builds: number; calls: number; reservations: number };
  api: ApiServer | null;
  start(o?: { listen?: boolean }): Promise<{ url: string | null }>;
  stop(): Promise<void>;
}

export async function composeEngine(config: EngineConfig, o: ComposeOverrides = {}): Promise<Engine> {
  const clock = o.clock ?? systemClock;
  const log = o.log ?? ((line: string) => console.log(line));
  const onError = (where: string) => (e: unknown) => log(`${where}: ${techError(e)}`);

  // Frozen prompt, schema and profile are verified against PROVENANCE.json before anything else happens.
  const pipeline = createTextPipeline();
  const db = openDb(config.dbPath);
  let engine: Engine | null = null;
  const instance = createInstance({
    db, clock, bootId: o.bootId,
    onLost: () => {
      log('instance: another process took over the database; shutting down');
      void engine?.stop().finally(() => { process.exitCode = 1; });
    },
  });
  let recovered;
  try {
    ({ recovered } = await instance.start());
  } catch (e) {
    db.close();
    throw e;
  }
  const bootId = instance.bootId;

  const artifacts = createArtifactStore(config.artifactsDir);
  const budget = createBudget({ db, clock, bootId, capMicro: config.budgetCapMicro, targetMicro: config.budgetTargetMicro });
  const events = createEventBus(onError('events'));

  let gmail: GmailPort;
  let oauth: OAuthPort | null;
  // V0.2 "Vyřízeno": the write port (INBOX off / on) goes only to the done service below, nowhere else.
  let inbox: GmailInboxPort;
  if (o.gmail) {
    ({ port: gmail, oauth } = o.gmail);
    inbox = o.gmail.inbox ?? { writable: () => false, archive: readOnlyInbox, unarchive: readOnlyInbox };
  } else {
    const g = createEngineGmail(config);
    gmail = g.port;
    oauth = g.gmail as unknown as OAuthPort;
    inbox = g.inbox;
  }

  const openRouter = o.openRouter ?? createOpenRouter({ apiKey: config.secrets.openrouterApiKey, clock });
  const jev = o.jev !== undefined ? o.jev : config.jevEnabled ? createJevPort({ apiKey: config.secrets.typesafeApiKey }) : null;
  const policy = createPolicy({ port: openRouter, clock, models: config.models });
  const runner = createRunner({ db, clock, bootId, budget, artifacts, openRouter, policy, jev, config });

  const segWorker = createSegWorker({
    db, clock, runner, pipeline, model: config.models.segmenter, schema: pipeline.frozen.segmentSchema,
    timeoutMs: config.segTimeoutS * 1000, onError: onError('segmenter'),
  });
  const jevWorker = createJevWorker({
    db, clock, runner, pipeline, events, enabled: config.jevEnabled && jev !== null, authWindowH: config.authWindowH, bootId,
    onClassified: () => segWorker.kick(), onError: onError('jev'),
  });

  // Ownership (review C3): once another process owns the database, nothing here writes to it any more. The check is
  // immediate (instance.isOwner); onLost additionally stops the scheduler, poller, workers and the API.
  const owner = () => instance.isOwner();                // on loss also triggers onLost (shutdown)
  const ownsNow = () => ownsDb(db, instance.bootId);      // side-effect free: an API request is answered before shutdown
  const lostError = () => new EngineError('conflict', 'this engine instance no longer owns the database');
  const lostResult = (account: string): AccountSyncResult =>
    ({ account, ok: false, mode: 'incremental', inserted: 0, status: 'error', error: 'instance_lost' });
  function guard<T extends object>(svc: T, methods: Array<keyof T>): T {
    const out = { ...svc } as T;
    for (const m of methods) {
      const f = svc[m] as unknown as (...a: unknown[]) => unknown;
      (out as Record<keyof T, unknown>)[m] = (...a: unknown[]) => {
        if (!ownsNow()) throw lostError();
        return f.apply(svc, a);
      };
    }
    return out;
  }

  // New mail goes to Jev right away (authentication messages are needed before the next edition).
  // linkKey: HMAC identity of link targets (korekce odkazů); the sync records the unsubscribe link of a message with it (V0.2).
  const linkKey = loadLinkKey(config.dataDir);
  const inner = createSyncService({ db, gmail, clock, linkKey });
  const afterSync = <R extends { inserted: number }>(rs: R[]): R[] => {
    if (rs.some((r) => r.inserted > 0)) jevWorker.kick();
    return rs;
  };
  const known = () => db.all<{ account: string }>('SELECT account FROM accounts ORDER BY account').map((r) => lostResult(r.account));
  const sync: EngineSyncService = {
    ...inner,
    syncAccount: async (a, x) => (owner() ? inner.syncAccount(a, x) : lostResult(a)),
    syncAll: async (x) => (owner() ? inner.syncAll(x).then(afterSync) : known()),
    rescanAll: async () => (owner() ? inner.rescanAll().then(afterSync) : known()),
    retryContent: async () => {
      if (!owner()) return 0;
      const n = await inner.retryContent();
      if (n > 0) jevWorker.kick();
      return n;
    },
  };
  const poller = createSyncPoller({ sync, clock, intervalS: config.syncIntervalS, onError: onError('sync') });
  const bootstrap = createBootstrapService({
    db, sync, clock, artifacts, accounts: () => gmail.accounts(), editorInputTokenLimit: config.editorInputTokenLimit,
  });

  // Korekce odkazů: links of the HTML parts are read from the originals at build time (HMAC identity, no stored target).
  // A message synced before V0.2 "Odhlášení newsletteru" gets its unsubscribe record when a build reads its original.
  const links = { fetcher: createLinkFetcher({ gmail, clock, onError: onError('links'), onFull: (r, full) => {
    if (!hasUnsubscribeRecord(db, r.seq)) recordUnsubscribe(db, r.seq, detectUnsubscribe(linkKey, full), clock.now());
  } }), key: linkKey };

  // Korekce po vydání č. 1: a build (and a diagnostic rebuild) waits ≤ PREPROCESS_WAIT_S for Jev/segmentation of its snapshot.
  const preprocess = createPreprocessor({ db, clock, pipeline, jevWorker, segWorker, jevEnabled: config.jevEnabled && jev !== null });
  const diag = createDiag({
    db, clock, artifacts, runner, editorSchema: pipeline.frozen.editorSchema, timeoutS: config.buildTimeoutS,
    pipeline, editorModel: config.models.editor, editorInputTokenLimit: config.editorInputTokenLimit, preprocess,
    preprocessWaitS: config.preprocessWaitS, links, linkFetchTimeoutS: config.linkFetchTimeoutS,
  });
  const builds = createBuildService({
    db, clock, bootId, artifacts, events, sync, runner, pipeline, editorSchema: pipeline.frozen.editorSchema,
    editorModel: config.models.editor, preprocess, links,
    config: { buildTimeoutS: config.buildTimeoutS, buildSyncTimeoutS: config.buildSyncTimeoutS, editorInputTokenLimit: config.editorInputTokenLimit,
      preprocessWaitS: config.preprocessWaitS, linkFetchTimeoutS: config.linkFetchTimeoutS },
    onError: onError('build'),
  });
  const scheduler = createScheduler({
    db, clock, builds, catchupMin: config.scheduleCatchupMin, events, editionTtlH: config.editionTtlH, onError: onError('scheduler'),
  });
  let research: EngineResearchService | null = null;
  const queries = createQueries({
    db, clock, artifacts, budget, pipeline, nextSlot: () => scheduler.nextSlot(), nextRetry: () => scheduler.nextRetry(),
    research: () => research!.status(),
    config: { editionTtlH: config.editionTtlH, authWindowH: config.authWindowH, jevEnabled: config.jevEnabled && jev !== null },
  });
  const feedback = createFeedbackService({ db, clock, queries });
  const saved = createSavedService({ db, clock, artifacts, events, queries });
  const done = createDoneService({ db, clock, events, gmail, inbox, queries });
  const doneRecovered = done.recover();
  if (doneRecovered > 0) log(`done: ${doneRecovered} interrupted archive operations marked for the reader`);
  const linkResolver = createLinkResolver({ db, clock, artifacts, gmail, key: linkKey, config: { editionTtlH: config.editionTtlH } });
  // V0.2 "Odhlášení newsletteru": offers and verified targets of unsubscribe links (read-only Gmail, on a click only).
  const unsubscribe = createUnsubscribeService({ db, clock, queries, gmail, key: linkKey });
  // V0.2 "Zjisti víc": own processes, own budget; nothing here waits for it (recovery of interrupted requests runs now).
  research = createResearchService({
    db, clock, bootId, artifacts, events, saved, links: linkResolver,
    agent: o.researchAgent ?? createClaudeAgent({ bin: config.research.claudeBin }), config: config.research,
    editionTtlH: config.editionTtlH, dataDir: config.dataDir, onError: onError('research'),
  });
  const researchSvc = research;
  // V0.2 "Vysvětli": explanations from the editor's model on the reader's click (runner, policy, shared budget).
  const explain = createExplanationService({
    db, clock, bootId, artifacts, runner, pipeline, model: config.models.explainer, editionTtlH: config.editionTtlH,
    onError: onError('explain'),
  });
  // V0.2 "Kalibrace redakce": seeds the policy versions from engine/frozen (before any build can start) and recovers an
  // interrupted analysis. The analyst runs only on the reader's click; versions change only on the reader's approval.
  const policyDocs = createPolicyService({
    db, clock, bootId, artifacts, events, runner, pipeline, model: config.models.analyst, onError: onError('policy'),
  });

  let started = false;
  let stopping: Promise<void> | null = null;
  let researchSweep: ReturnType<typeof setInterval> | null = null;

  engine = {
    config, db, clock, instance, artifacts, budget, events, gmail, oauth, sync, poller, pipeline, runner, bootstrap, diag, builds,
    scheduler, queries, feedback, saved, done, research: researchSvc, explain, policy: policyDocs, jevWorker, segWorker, recovered, api: null,

    async start(so = {}) {
      if (started) throw new Error('engine already started');
      started = true;
      // Recovery is done (instance.start); only now the scheduler, workers and API (architecture §8.6 step 3).
      // Editions published before schema v5 get their persistent item numbers (in build order) before anyone reads them.
      const numbered = numberPublishedItems(db, artifacts);
      if (numbered > 0) log(`items: numbered ${numbered} items of earlier editions`);
      scheduler.start();
      poller.start();
      jevWorker.start();
      segWorker.start();
      poller.kick();
      void researchSvc.checkAvailability().then((ok) => { if (!ok && config.research.enabled) log('research: claude CLI not available'); });
      // Research and explanations live as long as their item (saved, or the edition within EDITION_TTL_H).
      const sweepResearch = () => {
        try { researchSvc.sweep(); } catch (e) { onError('research')(e); }
        try { explain.sweep(); } catch (e) { onError('explain')(e); }
      };
      sweepResearch();
      researchSweep = setInterval(sweepResearch, 3_600_000);
      researchSweep.unref();
      if (so.listen === false) return { url: null };
      // Every mutation reachable over the API is refused once ownership is lost (reads stay available until stop).
      const api = createApiServer({
        queries, events, oauth,
        builds: guard(builds, ['trigger']),
        feedback: guard(feedback, ['add']),
        saved: guard(saved, ['save', 'remove']),
        done: guard(done, ['mark', 'undo']),
        links: linkResolver,
        unsubscribe,
        research: guard(researchSvc, ['start', 'ask', 'cancel', 'retry', 'remove']),
        explain: guard(explain, ['explain']),
        policy: guard(policyDocs, ['analyze', 'accept', 'unaccept', 'edit', 'reject', 'rebase', 'apply', 'confirmNoChange', 'reopen', 'revert']),
        bootstrap: guard(bootstrap, ['importT20', 'scan', 'resolve']),
        diag: guard(diag, ['replay', 'rerun', 'rebuild']),
        sync: { runNow: () => poller.runNow() },
        onAccountConnected: (account) => {
          log(`oauth: account connected (${account})`);
          poller.kick();
        },
        webDir: o.webDir, log, lanHosts: config.lanHosts,
      });
      engine!.api = api;
      const port = await api.listen(config.port, config.host);
      const shown = config.host === '0.0.0.0' ? 'localhost' : config.host.includes(':') ? `[${config.host}]` : config.host;
      return { url: `http://${shown}:${port}/` };
    },

    stop() {
      if (stopping) return stopping;
      stopping = (async () => {
        scheduler.stop();
        if (researchSweep) clearInterval(researchSweep);
        await engine!.api?.close();
        // In-flight model calls are aborted; an unfinished build stays 'building' and the next start marks it
        // 'interrupted' (its messages stay pending). Waiting for a 600 s editor call is not an option on shutdown.
        await Promise.allSettled([poller.stop(), jevWorker.stop(), segWorker.stop(), researchSvc.stop(), explain.stop(), policyDocs.stop()]);
        try { instance.stop(); } catch { /* DB may be gone */ }
        try { db.close(); } catch { /* already closed */ }
      })();
      return stopping;
    },
  };
  return engine;
}

export type { SyncService };
