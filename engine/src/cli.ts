import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { jsonFiles } from '../../src/store.js';
import { techError } from '../../src/util.js';
import { createArtifactStore } from './artifacts.ts';
import { createBootstrapService, T20_EXPECTED } from './bootstrap/bootstrap.ts';
import { historicalizePending } from './bootstrap/historicalize.ts';
import { createBudget } from './budget.ts';
import { systemClock } from './clock.ts';
import { composeEngine, loadEngineEnv, REPO_ROOT, type Engine } from './compose.ts';
import { loadConfig, type EngineConfig } from './config.ts';
import { getMeta, openDb } from './db.ts';
import { createQueries } from './edition/queries.ts';
import { isEngineError } from './errors.ts';
import { HEARTBEAT_FRESH_MS } from './instance.ts';
import { nextSlotAfter } from './scheduler.ts';
import { runSmoke } from './smoke.ts';
import { createTextPipeline } from './text/pipeline.ts';
import type { BootstrapDto } from './types.ts';
import { createEngineGmail } from './gmail/port.ts';
import { loadLinkKey } from './edition/links.ts';
import { extractMessageLinks } from './text/links.ts';
import { prepareHtmlLinks } from './text/prepare.ts';
import { MESSAGE_COLUMNS, toRaw, type MessageRow } from './work/shared.ts';

// ReMail Engine 0.1 – operator CLI: `npm -w engine run cli -- <command>` or `node engine/src/cli.ts <command>`.
// Commands that change the database claim the single-instance lock and therefore refuse to run while the engine runs
// (the bootstrap scan and boundary are also available in the UI). Output is technical only: never message text,
// tokens or keys.

const USAGE = `Použití: node engine/src/cli.ts <příkaz> [volby]

  status                              stav enginu (počty, účty, bootstrap, rozpočet) – jen čtení
  import-tokens [--from <soubor>] [--account <email>]… [--force]
                                      zkopíruje OAuth tokeny (výchozí data/tokens.json testovacího nástroje)
  import-t20 [--from <adresář>]       import identit T20 (výchozí spike/t20/T20), ověří SHA-256
  activation-scan                     aktivační kontrola: rescan všech účtů (Gmail GET), report
  boundary <ISO> --confirm [--report <sha256>]
                                      nastaví hranici historické pošty (jednou, nevratné)
  historicalize --before <ISO> [--confirm]
                                      čekající zprávy přijaté před časem přesune do historické pošty
                                      (nevratné; bez --confirm jen počty; report jen s počty)
  replay <buildId>                    deterministické znovusestavení vydání, porovnání hashe
  rerun <buildId> --confirm [--model <m>] [--effort <e>] [--max-tokens <n>]
                                      placené znovuspuštění redaktora nad zmrazeným vstupem
  rebuild <buildId> --confirm         diagnostický rebuild: stejný korpus zpráv, dnešní předzpracování,
                                      prompt a profil (placené; vydání ani delta se nemění)
  links <buildId> --ref <n>           diagnostika odkazů HTML části zprávy #n vydání (Gmail GET, bez modelu,
                                      jen čtení): maskovaný kontext jako ve vstupu redaktora, z cíle jen host
  smoke --confirm                     živý smoke test (Gmail, OpenRouter, Jev; vytvoří jedno vydání)
`;

type Opts = Record<string, string | boolean | string[] | undefined>;

function out(v: unknown): void {
  console.log(JSON.stringify(v, null, 2));
}

function bootSummary(b: BootstrapDto): unknown {
  const report = b.report as { marks?: { total: number; found: number }; pendingByDay?: unknown; proposedBoundary?: unknown;
    estimates?: unknown; unavailableAccounts?: unknown } | null;
  return {
    status: b.status,
    activationFrom: b.activationFrom === null ? null : new Date(b.activationFrom).toISOString(),
    t20Count: b.t20Count,
    boundary: b.boundary === null ? null : new Date(b.boundary).toISOString(),
    counts: b.counts,
    reportSha256: b.reportSha256,
    jevTerms: b.jevTerms,
    ...(report ? { report: { marks: report.marks, pendingByDay: report.pendingByDay, proposedBoundary: report.proposedBoundary,
      estimates: report.estimates, unavailableAccounts: report.unavailableAccounts } } : {}),
  };
}

// Fails fast when another process holds a fresh heartbeat (instead of the 35 s takeover wait).
function assertEngineStopped(config: EngineConfig): void {
  if (!existsSync(config.dbPath)) return;
  const db = openDb(config.dbPath);
  try {
    const inst = getMeta<{ bootId: string; heartbeatAt: number }>(db, 'instance');
    if (inst && Date.now() - inst.heartbeatAt < HEARTBEAT_FRESH_MS) {
      throw new Error('engine běží nad stejnou databází – zastav ho (nebo použij UI) a příkaz zopakuj');
    }
  } finally {
    db.close();
  }
}

async function withEngine<T>(config: EngineConfig, fn: (e: Engine) => Promise<T> | T): Promise<T> {
  assertEngineStopped(config);
  const engine = await composeEngine(config, { log: (l) => console.error(l) });
  try {
    return await fn(engine);
  } finally {
    await engine.stop();
  }
}

// Read-only status without claiming the instance (works while the engine runs).
function status(config: EngineConfig): unknown {
  if (!existsSync(config.dbPath)) return { db: 'missing', dataDir: config.dataDir };
  const db = openDb(config.dbPath);
  try {
    const clock = systemClock;
    const artifacts = createArtifactStore(config.artifactsDir);
    const budget = createBudget({ db, clock, bootId: 'cli-status', capMicro: config.budgetCapMicro, targetMicro: config.budgetTargetMicro });
    const queries = createQueries({
      db, clock, artifacts, budget, pipeline: createTextPipeline(), nextSlot: () => nextSlotAfter(clock.now()),
      config: { editionTtlH: config.editionTtlH, authWindowH: config.authWindowH, jevEnabled: config.jevEnabled },
    });
    const boot = createBootstrapService({ db, sync: { rescanAll: async () => [] }, clock, artifacts, accounts: () => [] }).status();
    return { status: queries.status(), editions: queries.list(), bootstrap: bootSummary(boot) };
  } finally {
    db.close();
  }
}

// Korekce odkazů: what the editor would get about the links of the HTML part of message #n of a build, read from the
// original right now (Gmail GET; works while the engine runs, claims nothing). Never prints a target, only its host.
async function linkDiagnostics(config: EngineConfig, buildId: number, n: number): Promise<unknown> {
  if (!existsSync(config.dbPath)) throw new Error('engine database missing');
  const db = openDb(config.dbPath);
  let row: MessageRow | undefined;
  try {
    row = db.get<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM build_messages b JOIN messages m ON m.seq = b.message_seq JOIN message_content c ON c.seq = m.seq
        WHERE b.build_id = ? AND b.ref_n = ?`, buildId, n);
  } finally {
    db.close();
  }
  if (!row) throw new Error(`build ${buildId} has no message #${n}`);
  const raw = toRaw(row);
  const full = await createEngineGmail(config).port.getFull(raw.account, raw.gmailId);
  if (full === null) return { buildId, ref: `#${n}`, original: 'not_found' };
  const x = extractMessageLinks(full);
  const p = prepareHtmlLinks(raw, { isAuth: false }, x.links, loadLinkKey(config.dataDir));
  const host = (href: string) => { try { return new URL(href).host; } catch { return '?'; } };
  return {
    buildId, ref: `#${n}`, htmlParts: x.htmlParts, partial: x.partial, extracted: x.links.length,
    listed: p.links.length, dropped: p.dropped, leftOut: x.links.length - p.links.length - p.dropped,
    links: p.links.map((l) => ({ host: host(l.href), context: l.line })),
  };
}

// Copies OAuth tokens of the test tool (data/tokens.json) into <ENGINE_DATA_DIR>/tokens.json. Tokens are never printed.
function importTokens(config: EngineConfig, o: Opts): unknown {
  const from = resolve(typeof o.from === 'string' ? o.from : config.importTokensFrom ?? resolve(REPO_ROOT, 'data/tokens.json'));
  if (from === config.tokensPath) throw new Error('source and target are the same file');
  let src: Record<string, Record<string, unknown>>;
  try {
    src = JSON.parse(readFileSync(from, 'utf8'));
  } catch {
    throw new Error(`cannot read ${from}`);
  }
  if (!src || typeof src !== 'object' || Array.isArray(src)) throw new Error('tokens file must be an object keyed by account');
  const wanted = (o.account as string[] | undefined) ?? Object.keys(src);
  mkdirSync(config.dataDir, { recursive: true }); // first command on a fresh install
  const files = jsonFiles(config.dataDir);
  const target = files.readJson('tokens.json', {}) as Record<string, unknown>;
  const imported: string[] = [], skipped: string[] = [], missing: string[] = [];
  for (const account of wanted) {
    const t = src[account];
    if (!t || typeof t !== 'object' || typeof t.refresh_token !== 'string') {
      missing.push(account);
      continue;
    }
    if (target[account] && !o.force) {
      skipped.push(account);
      continue;
    }
    target[account] = t;
    imported.push(account);
  }
  if (imported.length) files.writeJson('tokens.json', target);
  return { from, to: config.tokensPath, imported, skippedExisting: skipped, missingOrWithoutRefreshToken: missing };
}

async function main(argv: string[]): Promise<number> {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      from: { type: 'string' }, account: { type: 'string', multiple: true }, force: { type: 'boolean' },
      confirm: { type: 'boolean' }, report: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' },
      'max-tokens': { type: 'string' }, before: { type: 'string' }, ref: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, arg] = positionals;
  if (!cmd || o.help) {
    process.stdout.write(USAGE);
    return cmd ? 0 : 2;
  }
  loadEngineEnv();
  const config = loadConfig(process.env, REPO_ROOT);
  const buildId = () => {
    if (!arg || !/^[1-9][0-9]*$/.test(arg)) throw new Error('buildId required');
    return Number(arg);
  };

  switch (cmd) {
    case 'status':
      out(status(config));
      return 0;

    case 'import-tokens':
      out(importTokens(config, o));
      return 0;

    case 'import-t20': {
      const dir = resolve(typeof o.from === 'string' ? o.from : resolve(REPO_ROOT, 'spike/t20/T20'));
      out(await withEngine(config, (e) => bootSummary(e.bootstrap.importT20(dir, T20_EXPECTED))));
      return 0;
    }

    case 'activation-scan':
      out(await withEngine(config, async (e) => bootSummary(await e.bootstrap.scan())));
      return 0;

    case 'boundary': {
      const at = arg ? Date.parse(arg) : NaN;
      if (!Number.isFinite(at)) throw new Error('boundary needs an ISO time, e.g. 2026-11-19T06:00:00Z');
      return await withEngine(config, (e) => {
        const cur = e.bootstrap.status();
        const sha = typeof o.report === 'string' ? o.report : cur.reportSha256;
        if (!o.confirm) {
          out({ wouldSet: new Date(at).toISOString(), reportSha256: sha, status: cur.status,
            note: 'nothing changed; repeat with --confirm (irreversible)' });
          return 1;
        }
        out(bootSummary(e.bootstrap.resolve(at, sha ?? '')));
        return 0;
      });
    }

    case 'historicalize': {
      const before = typeof o.before === 'string' ? Date.parse(o.before) : NaN;
      if (!Number.isFinite(before)) throw new Error('historicalize needs --before <ISO>, e.g. 2026-11-25T06:00:00Z');
      return await withEngine(config, (e) => {
        const r = historicalizePending({ db: e.db, clock: e.clock, artifacts: e.artifacts }, before, { confirm: o.confirm === true });
        out(r.confirmed ? r : { ...r, note: 'nothing changed; repeat with --confirm (irreversible)' });
        return r.confirmed ? 0 : 1;
      });
    }

    case 'replay':
      out(await withEngine(config, (e) => e.diag.replay(buildId())));
      return 0;

    case 'rerun': {
      const id = buildId();
      if (!o.confirm) throw new Error('rerun is a paid call; repeat with --confirm');
      const override: { model?: string; effort?: string; maxTokens?: number } = {};
      if (typeof o.model === 'string') override.model = o.model;
      if (typeof o.effort === 'string') override.effort = o.effort;
      if (typeof o['max-tokens'] === 'string') override.maxTokens = Number(o['max-tokens']);
      out(await withEngine(config, (e) => e.diag.rerun(id, override)));
      return 0;
    }

    case 'rebuild': {
      const id = buildId();
      if (!o.confirm) throw new Error('rebuild is a paid call; repeat with --confirm');
      out(await withEngine(config, (e) => e.diag.rebuild(id)));
      return 0;
    }

    case 'links': {
      const id = buildId();
      const n = typeof o.ref === 'string' && /^[1-9][0-9]*$/.test(o.ref) ? Number(o.ref) : NaN;
      if (!Number.isFinite(n)) throw new Error('links needs --ref <n> (message #n of the edition)');
      out(await linkDiagnostics(config, id, n));
      return 0;
    }

    case 'smoke':
      if (!o.confirm) throw new Error('smoke uses live Gmail, OpenRouter and Jev and creates an edition; repeat with --confirm');
      return (await withEngine(config, (e) => runSmoke(e, (l) => console.log(l)))) ? 0 : 1;

    default:
      process.stderr.write(USAGE);
      return 2;
  }
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
  const msg = isEngineError(e) ? `${e.code}: ${e.message}` : e instanceof Error && !(e as { response?: unknown }).response ? e.message : techError(e);
  console.error(`error: ${msg}`);
  process.exitCode = 1;
});
