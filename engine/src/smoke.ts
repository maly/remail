import { readFileSync } from 'node:fs';
import { OAuth2Client } from 'google-auth-library';
import { techError } from '../../src/util.js';
import type { Engine } from './compose.ts';
import type { EngineConfig } from './config.ts';

// Integration smoke test over LIVE Gmail, OpenRouter and Jev (architecture §14, spec §12). Only on explicit request
// (`npm -w engine run smoke`). It synchronizes (GET only), classifies and segments within the budget, creates ONE real
// ad hoc edition (which consumes the current delta, like "Vydat teď") and verifies that the mailbox state did not
// change: label counters and the profile before and after must be identical. Prints technical facts only.

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const LABELS = ['INBOX', 'UNREAD', 'STARRED', 'IMPORTANT', 'SENT', 'DRAFT', 'SPAM', 'TRASH'];

type Counters = Record<string, number | string | null>;

// Read-only snapshot of one mailbox: system label counters + profile totals. GET only; refreshed access tokens stay in
// memory (the stored refresh token is unchanged).
async function mailboxSnapshot(config: EngineConfig, account: string): Promise<Counters> {
  const tokens = (JSON.parse(readFileSync(config.tokensPath, 'utf8')) as Record<string, object>)[account];
  if (!tokens) throw new Error('no token');
  const c = new OAuth2Client(config.secrets.googleClientId ?? '', config.secrets.googleClientSecret ?? '', config.googleRedirectUri);
  c.setCredentials(tokens);
  const get = async (path: string) => (await c.request<Record<string, unknown>>({ url: `${API}${path}`, method: 'GET' })).data;
  const out: Counters = {};
  const p = await get('/profile');
  out['profile.messagesTotal'] = p.messagesTotal as number;
  out['profile.threadsTotal'] = p.threadsTotal as number;
  for (const id of LABELS) {
    const l = await get(`/labels/${id}`);
    for (const k of ['messagesTotal', 'messagesUnread', 'threadsTotal', 'threadsUnread']) out[`${id}.${k}`] = (l[k] as number) ?? null;
  }
  return out;
}

export async function runSmoke(engine: Engine, log: (line: string) => void): Promise<boolean> {
  const { config } = engine;
  const accounts = engine.gmail.accounts();
  if (!accounts.length) throw new Error('no connected Gmail account (tokens.json is empty)');
  const boot = engine.bootstrap.status();
  if (boot.status !== 'resolved') throw new Error(`bootstrap is ${boot.status}; resolve it first (activation-scan, boundary)`);
  if (!config.secrets.openrouterApiKey) throw new Error('OPENROUTER_API_KEY is not set');

  const snap = async () => Object.fromEntries(await Promise.all(accounts.map(async (a) => {
    try {
      return [a, await mailboxSnapshot(config, a)] as const;
    } catch (e) {
      return [a, { error: techError(e) }] as const;
    }
  })));

  log(`smoke: ${accounts.length} account(s); mailbox snapshot before`);
  const before = await snap();

  const synced = await engine.sync.syncAll();
  for (const r of synced) log(`smoke: sync ${r.account}: ${r.mode} ok=${r.ok} inserted=${r.inserted}${r.error ? ` error=${r.error}` : ''}`);
  log(`smoke: content retried: ${await engine.sync.retryContent()}`);
  await engine.jevWorker.runOnce();
  await engine.segWorker.runOnce();

  const t = engine.builds.trigger('adhoc');
  if (!t.started) throw new Error(`edition not started: ${t.code}`);
  log(`smoke: build ${t.buildId} started`);
  await engine.builds.whenIdle();
  const b = engine.db.get<{ status: string; fail_reason: string | null; fail_detail: string | null; snapshot_count: number | null;
    incomplete: number; started_at: number; finished_at: number | null }>(
    'SELECT status, fail_reason, fail_detail, snapshot_count, incomplete, started_at, finished_at FROM builds WHERE id = ?', t.buildId)!;
  log(`smoke: build ${t.buildId}: ${b.status}${b.fail_reason ? ` (${b.fail_reason}: ${b.fail_detail ?? ''})` : ''}, ` +
    `messages=${b.snapshot_count ?? 0}, incomplete=${b.incomplete === 1}, seconds=${b.finished_at ? Math.round((b.finished_at - b.started_at) / 1000) : '?'}`);
  let replayOk = true;
  if (b.status === 'published') {
    const r = engine.diag.replay(t.buildId);
    replayOk = r.identical;
    log(`smoke: replay identical=${r.identical}`);
  }
  const budget = engine.budget.today();
  log(`smoke: budget ${budget.day}: committed ${budget.committedUsd.toFixed(4)} USD of ${budget.capUsd} (overTarget=${budget.overTarget})`);

  const after = await snap();
  let same = true;
  for (const a of accounts) {
    const x = before[a] as Counters, y = after[a] as Counters;
    const diff = Object.keys({ ...x, ...y }).filter((k) => x[k] !== y[k]);
    if (diff.length) {
      same = false;
      log(`smoke: ${a}: mailbox counters differ (${diff.join(', ')}) – new mail during the run can explain INBOX/UNREAD/total; check manually`);
    } else {
      log(`smoke: ${a}: mailbox counters identical`);
    }
  }
  const ok = (b.status === 'published' || b.status === 'empty') && replayOk && same;
  log(`smoke: ${ok ? 'PASSED' : 'FAILED'}`);
  return ok;
}
