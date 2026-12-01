import { inspect } from 'node:util';
import { resolve } from 'node:path';
import type { Micro } from './types.ts';

// Engine configuration from ENGINE_* and related env variables (architecture §15.5) plus the frozen
// model configurations and prices. Deliberately independent of src/config.js, which throws on import
// when HOST is not loopback (§4).

export const OPENROUTER_PROVIDER = Object.freeze({
  only: ['deepinfra/fp8/priority'],
  allow_fallbacks: false,
  require_parameters: true,
  data_collection: 'deny',
  zdr: true,
});

// One approved OpenRouter endpoint of a model: its tag, its service tier as OpenRouter lists it (null = the endpoint has
// no tier) and its frozen price. The policy refuses an endpoint whose live tier or price differs.
export interface FrozenRoute {
  readonly endpoint: string;
  readonly serviceTier: string | null;
  readonly priceInUsdPerMTok: number;
  readonly priceOutUsdPerMTok: number;
}

// The primary endpoint (the fields of FrozenRoute on the model itself) and approved fallback endpoints in order
// (decision 26. 11. 2026 after the DeepInfra outage). Every call is pinned to exactly one endpoint without OpenRouter
// fallbacks; the policy picks the first endpoint that passes every check right before the call (models/policy.ts).
// Request bodies and configuration hashes always name the primary endpoint, so caches and build hashes do not depend
// on which endpoint served a call; the runner records the endpoint actually used.
export interface FrozenOrModel extends FrozenRoute {
  readonly provider: 'openrouter';
  readonly model: string;
  readonly maxTokens: number;
  readonly reasoningEffort: string;
  readonly stream: true;
  readonly fallbacks: readonly FrozenRoute[];
}

// Fallbacks: other providers than DeepInfra (its endpoints fail together), fp8 like the primary, ZDR, reasoning,
// response_format and structured outputs, max output ≥ 384k. Prices as listed by OpenRouter on 26. 11. 2026.
const OR_FALLBACKS: readonly FrozenRoute[] = Object.freeze([
  Object.freeze({ endpoint: 'cohere/fp8', serviceTier: null, priceInUsdPerMTok: 0.115, priceOutUsdPerMTok: 0.4 }),
  Object.freeze({ endpoint: 'crusoe/fp8', serviceTier: null, priceInUsdPerMTok: 0.1885, priceOutUsdPerMTok: 0.78 }),
]);

// Fallbacks of the explainer model (deepseek-v4-pro-0813): fp8, ZDR, no tier, providers other than DeepInfra.
const EXPLAIN_FALLBACKS: readonly FrozenRoute[] = Object.freeze([
  Object.freeze({ endpoint: 'coreweave/fp8', serviceTier: null, priceInUsdPerMTok: 1.31, priceOutUsdPerMTok: 3.96 }),
  Object.freeze({ endpoint: 'nebius/fp8', serviceTier: null, priceInUsdPerMTok: 1.32, priceOutUsdPerMTok: 3.96 }),
]);

export function routesOf(m: FrozenOrModel): FrozenRoute[] {
  return [{ endpoint: m.endpoint, serviceTier: m.serviceTier, priceInUsdPerMTok: m.priceInUsdPerMTok,
    priceOutUsdPerMTok: m.priceOutUsdPerMTok }, ...m.fallbacks];
}

export interface FrozenModels {
  readonly editor: FrozenOrModel;         // T20 configuration N (§10.1)
  readonly segmenter: FrozenOrModel;      // T22 control, variant C (§8.2)
  readonly explainer: FrozenOrModel;      // V0.2 "Vysvětli": the editor's model, short answers on a click
  readonly analyst: FrozenOrModel;        // V0.2 "Kalibrace redakce": the editor's model analysing feedback on a click
  readonly jev: { readonly provider: 'typesafe'; readonly model: string };
}

export const FROZEN_MODELS: FrozenModels = Object.freeze({
  editor: Object.freeze({
    provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1017', endpoint: 'deepinfra/fp8/priority',
    serviceTier: 'priority', maxTokens: 128_000, reasoningEffort: 'high', stream: true, priceInUsdPerMTok: 0.147,
    priceOutUsdPerMTok: 0.441, fallbacks: OR_FALLBACKS,
  } as const),
  segmenter: Object.freeze({
    provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1017', endpoint: 'deepinfra/fp8/priority',
    serviceTier: 'priority', maxTokens: 8_000, reasoningEffort: 'none', stream: true, priceInUsdPerMTok: 0.147,
    priceOutUsdPerMTok: 0.441, fallbacks: OR_FALLBACKS,
  } as const),
  // DeepSeek V4 Pro with low reasoning (pokyn 27. 11. 2026: the Flash editor model without reasoning explained poorly; no
  // V4.1 Pro on OpenRouter). Same primary endpoint family as the editor, fp8 + ZDR fallbacks outside DeepInfra.
  explainer: Object.freeze({
    provider: 'openrouter', model: 'deepseek/deepseek-v4-pro-0813', endpoint: 'deepinfra/fp8/priority',
    serviceTier: 'priority', maxTokens: 16_000, reasoningEffort: 'low', stream: true, priceInUsdPerMTok: 1.95,
    priceOutUsdPerMTok: 3.9, fallbacks: EXPLAIN_FALLBACKS,
  } as const),
  // Same model, endpoints and prices as the editor; reasoning like the editor, a smaller output cap.
  analyst: Object.freeze({
    provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1017', endpoint: 'deepinfra/fp8/priority',
    serviceTier: 'priority', maxTokens: 64_000, reasoningEffort: 'high', stream: true, priceInUsdPerMTok: 0.147,
    priceOutUsdPerMTok: 0.441, fallbacks: OR_FALLBACKS,
  } as const),
  jev: Object.freeze({ provider: 'typesafe', model: 'jev-1.14.0' } as const),
});

// Secrets live in a non-enumerable property: JSON.stringify(config) and util.inspect(config) never show them.
export interface EngineSecrets {
  readonly googleClientId: string | null;
  readonly googleClientSecret: string | null;
  readonly openrouterApiKey: string | null;
  readonly typesafeApiKey: string | null;
}

export interface EngineConfig {
  readonly host: string;
  readonly lanHosts: readonly string[];   // ENGINE_LAN_HOSTS: extra Host/Origin names for the home LAN (no port)
  readonly port: number;
  readonly dataDir: string;               // absolute; holds engine.db, tokens.json, artifacts/
  readonly dbPath: string;
  readonly tokensPath: string;
  readonly artifactsDir: string;
  readonly googleRedirectUri: string;
  readonly importTokensFrom: string | null; // reserved: one-off import of root data/tokens.json (later WP)
  readonly syncIntervalS: number;
  readonly buildTimeoutS: number;
  readonly buildSyncTimeoutS: number;
  readonly preprocessWaitS: number;
  readonly linkFetchTimeoutS: number;     // korekce odkazů: reading the originals of the snapshot for HTML links       // wait for Jev/segmentation of the snapshot before freeze (≤ 120 s)
  readonly segTimeoutS: number;
  readonly editorInputTokenLimit: number;
  readonly editionTtlH: number;
  readonly authWindowH: number;
  readonly budgetTargetMicro: Micro;
  readonly budgetCapMicro: Micro;
  readonly jevEnabled: boolean;
  readonly jevReserveUsdPerMTok: number;  // conservative reservation rate while Jev billing is unknown (§9)
  readonly jevPriceUsdPerMTok: number | null; // null → Jev reservations settle as 'unknown'
  readonly scheduleCatchupMin: number;
  readonly artifactRetentionDays: number | null; // null → never delete
  readonly models: FrozenModels;
  readonly research: ResearchConfig;
  readonly secrets: EngineSecrets;
}

// V0.2 "Zjisti víc": the research agent (Claude Code headless over the existing OAuth login) and its own daily budget,
// independent of the editor's BUDGET_CAP_USD. Amounts are the API list-price equivalent, not billed money.
export interface ResearchConfig {
  readonly enabled: boolean;
  readonly claudeBin: string;              // the Claude Code CLI executable
  readonly model: string;                  // 'sonnet' = Claude Sonnet 5.5 (experiment r1)
  readonly dailyBudgetMicro: Micro;
  readonly maxRequestMicro: Micro;         // --max-budget-usd of one request (research or follow-up)
  readonly concurrency: number;            // researches of different items running at once
  readonly timeoutS: number;
  readonly claudeConfigDir: string | null; // where Claude Code keeps sessions (null → CLAUDE_CONFIG_DIR or ~/.claude)
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

type Env = Record<string, string | undefined>;

function str(env: Env, name: string): string | null {
  const v = env[name]?.trim();
  return v ? v : null;
}

// Accepts a decimal comma too ("0,5"), as the Czech docs write it.
function num(env: Env, name: string, def: number | null, o: { int?: boolean; min?: number; max?: number } = {}): number | null {
  const raw = str(env, name);
  if (raw === null) return def;
  const v = Number(raw.replace(',', '.'));
  if (!Number.isFinite(v) || (o.int && !Number.isInteger(v)) || (o.min !== undefined && v < o.min) ||
      (o.max !== undefined && v > o.max)) {
    throw new Error(`invalid ${name}`);
  }
  return v;
}

function req(env: Env, name: string, def: number, o: { int?: boolean; min?: number; max?: number } = {}): number {
  return num(env, name, def, o) as number;
}

function bool(env: Env, name: string, def: boolean): boolean {
  const raw = str(env, name);
  if (raw === null) return def;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  throw new Error(`invalid ${name}`);
}

const usdToMicro = (usd: number): Micro => Math.round(usd * 1_000_000);

// Hard limits of the spec (review O7): env may lower them, never raise them; a higher value refuses to start.
export const MAX_BUILD_TIMEOUT_S = 600;
export const MAX_BUDGET_CAP_USD = 5;
export const MAX_PREPROCESS_WAIT_S = 120;    // korekce po vydání č. 1: at most 120 s within the 600 s build deadline

// Plain DNS name or IPv4 address, lower case: no port, scheme, wildcard, IPv6 brackets or whitespace.
const LAN_HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

// LAN access (user decision 2026-12-01): names under which the home LAN reaches the engine, accepted as Host/Origin
// next to the loopback names. The engine has no login; these names are the whole access decision.
function lanHosts(env: Env): string[] {
  const raw = str(env, 'ENGINE_LAN_HOSTS');
  if (raw === null) return [];
  const hosts = raw.split(',').map((h) => h.trim().toLowerCase());
  for (const h of hosts) if (!LAN_HOST.test(h)) throw new Error('invalid ENGINE_LAN_HOSTS (plain host names or IPv4, comma-separated)');
  return [...new Set(hosts)];
}

export function loadConfig(env: Env = process.env, cwd: string = process.cwd()): EngineConfig {
  const host = str(env, 'ENGINE_HOST') ?? '127.0.0.1';
  const lan = lanHosts(env);
  // Bind-all: inside the container (compose publishes the port on 127.0.0.1 only), or for explicitly listed LAN names.
  if (!LOOPBACK.has(host) && !(host === '0.0.0.0' && (bool(env, 'ENGINE_DOCKER', false) || lan.length > 0))) {
    throw new Error('ENGINE_HOST must be a loopback address (0.0.0.0 only with ENGINE_DOCKER=1 or ENGINE_LAN_HOSTS)');
  }
  const port = req(env, 'ENGINE_PORT', 3100, { int: true, min: 1 });
  if (port > 65535) throw new Error('invalid ENGINE_PORT');
  const dataDir = resolve(cwd, str(env, 'ENGINE_DATA_DIR') ?? './engine-data');
  const importFrom = str(env, 'ENGINE_IMPORT_TOKENS_FROM');

  const secrets: EngineSecrets = {
    googleClientId: str(env, 'GOOGLE_CLIENT_ID'),
    googleClientSecret: str(env, 'GOOGLE_CLIENT_SECRET'),
    openrouterApiKey: str(env, 'OPENROUTER_API_KEY'),
    typesafeApiKey: str(env, 'TYPESAFE_API_KEY'),
  };
  Object.defineProperties(secrets, {
    toJSON: { value: () => '[redacted]', enumerable: false },
    [inspect.custom]: { value: () => '[redacted]', enumerable: false },
  });
  Object.freeze(secrets);

  const budgetTarget = req(env, 'BUDGET_TARGET_USD', 2, { min: 0 });
  const budgetCap = req(env, 'BUDGET_CAP_USD', MAX_BUDGET_CAP_USD, { min: 0, max: MAX_BUDGET_CAP_USD });
  if (budgetTarget > budgetCap) throw new Error('BUDGET_TARGET_USD must not exceed BUDGET_CAP_USD');

  const config = {
    host,
    lanHosts: lan,
    port,
    dataDir,
    dbPath: resolve(dataDir, 'engine.db'),
    tokensPath: resolve(dataDir, 'tokens.json'),
    artifactsDir: resolve(dataDir, 'artifacts'),
    googleRedirectUri: str(env, 'GOOGLE_REDIRECT_URI') ?? `http://localhost:${port}/auth/google/callback`,
    importTokensFrom: importFrom ? resolve(cwd, importFrom) : null,
    syncIntervalS: req(env, 'SYNC_INTERVAL_S', 30, { int: true, min: 1 }),
    buildTimeoutS: req(env, 'BUILD_TIMEOUT_S', MAX_BUILD_TIMEOUT_S, { int: true, min: 1, max: MAX_BUILD_TIMEOUT_S }),
    buildSyncTimeoutS: req(env, 'BUILD_SYNC_TIMEOUT_S', 90, { int: true, min: 1 }),
    preprocessWaitS: req(env, 'PREPROCESS_WAIT_S', MAX_PREPROCESS_WAIT_S, { int: true, min: 0, max: MAX_PREPROCESS_WAIT_S }),
    linkFetchTimeoutS: req(env, 'LINK_FETCH_TIMEOUT_S', 60, { int: true, min: 0, max: MAX_PREPROCESS_WAIT_S }),
    segTimeoutS: req(env, 'SEG_TIMEOUT_S', 60, { int: true, min: 1 }),
    editorInputTokenLimit: req(env, 'EDITOR_INPUT_TOKEN_LIMIT', 900_000, { int: true, min: 1 }),
    editionTtlH: req(env, 'EDITION_TTL_H', 72, { min: 0 }),
    authWindowH: req(env, 'AUTH_WINDOW_H', 24, { min: 0 }),
    budgetTargetMicro: usdToMicro(budgetTarget),
    budgetCapMicro: usdToMicro(budgetCap),
    jevEnabled: bool(env, 'JEV_ENABLED', true),
    jevReserveUsdPerMTok: req(env, 'JEV_RESERVE_USD_PER_MTOK', 0.5, { min: 0 }),
    jevPriceUsdPerMTok: num(env, 'JEV_PRICE_USD_PER_MTOK', null, { min: 0 }),
    scheduleCatchupMin: req(env, 'SCHEDULE_CATCHUP_MIN', 180, { int: true, min: 0 }),
    artifactRetentionDays: num(env, 'ARTIFACT_RETENTION_DAYS', null, { int: true, min: 1 }),
    models: FROZEN_MODELS,
    research: Object.freeze({
      enabled: bool(env, 'RESEARCH_ENABLED', true),
      claudeBin: str(env, 'RESEARCH_CLAUDE_BIN') ?? 'claude',
      model: str(env, 'RESEARCH_MODEL') ?? 'sonnet',
      dailyBudgetMicro: usdToMicro(req(env, 'RESEARCH_BUDGET_USD', 5, { min: 0 })),
      maxRequestMicro: usdToMicro(req(env, 'RESEARCH_MAX_REQUEST_USD', 3, { min: 0.1 })),
      concurrency: req(env, 'RESEARCH_CONCURRENCY', 2, { int: true, min: 1, max: 8 }),
      timeoutS: req(env, 'RESEARCH_TIMEOUT_S', 900, { int: true, min: 30 }),
      claudeConfigDir: str(env, 'CLAUDE_CONFIG_DIR'),
    }),
  } as Omit<EngineConfig, 'secrets'> as EngineConfig;
  Object.defineProperty(config, 'secrets', { value: secrets, enumerable: false });
  return Object.freeze(config);
}
