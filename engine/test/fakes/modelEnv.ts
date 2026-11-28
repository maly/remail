import { join } from 'node:path';
import { createArtifactStore } from '../../src/artifacts.ts';
import { createBudget } from '../../src/budget.ts';
import { FROZEN_MODELS } from '../../src/config.ts';
import { openDb } from '../../src/db.ts';
import { createEventBus } from '../../src/events.ts';
import { createPolicy } from '../../src/models/policy.ts';
import { createRunner } from '../../src/models/runner.ts';
import type { ServerEvent } from '../../src/types.ts';
import { FakeClock } from './fakeClock.ts';
import { FakeJev } from './fakeJev.ts';
import { FakeOpenRouter } from './fakeOpenRouter.ts';
import { defer, tempDir } from './tmp.ts';

// WP4 test environment: real SQLite, artifact store and budget in a temp dir; fake OpenRouter, Jev and clock.

export const USD = 1_000_000;

export function modelEnv(t: { after(fn: () => void): void }, o: { jevPrice?: number | null; jev?: boolean } = {}) {
  const dir = tempDir(t);
  const db = openDb(join(dir, 'engine.db'));
  defer(t, () => db.close());
  const clock = new FakeClock('2026-11-26T10:00:00Z');
  const bootId = 'boot-test';
  const budget = createBudget({ db, clock, bootId, capMicro: 5 * USD, targetMicro: 2 * USD });
  const artifacts = createArtifactStore(join(dir, 'artifacts'));
  const or = new FakeOpenRouter(clock);
  const jev = new FakeJev();
  const policy = createPolicy({ port: or, clock, models: FROZEN_MODELS });
  const runner = createRunner({
    db, clock, bootId, budget, artifacts, openRouter: or, policy, jev: o.jev === false ? null : jev,
    config: { models: FROZEN_MODELS, jevReserveUsdPerMTok: 0.5, jevPriceUsdPerMTok: o.jevPrice ?? null },
  });
  const events = createEventBus();
  const seen: ServerEvent[] = [];
  events.on((e) => seen.push(e));
  return { dir, db, clock, bootId, budget, artifacts, or, jev, policy, runner, events, seen };
}

export type ModelEnv = ReturnType<typeof modelEnv>;

export const flush = async (n = 10) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

// Lets the test hold the budget at a given committed amount with an open reservation of any day.
export function holdBudget(env: ModelEnv, micro: number): number {
  const r = env.budget.reserve('editor', micro);
  if (!r.ok) throw new Error('holdBudget: reservation refused');
  return r.id;
}

export interface CallRow {
  id: number; kind: string; status: string; error: string | null; http_status: number | null; budget_id: number | null;
  request_path: string | null; request_sha256: string | null; raw_path: string | null; output_path: string | null;
  started_at: number; finished_at: number | null; cost_micro: number | null; served_provider: string | null;
  input_tokens: number | null; output_tokens: number | null; message_seq: number | null; provider: string; endpoint: string;
}

export const calls = (env: ModelEnv) => env.db.all<CallRow>('SELECT * FROM model_calls ORDER BY id');
export const ledger = (env: ModelEnv) => env.db.all<{
  id: number; kind: string; status: string; reserved_micro: number; actual_micro: number | null; cost_source: string | null;
}>('SELECT * FROM budget_ledger ORDER BY id');
