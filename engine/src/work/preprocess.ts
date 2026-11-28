import { MAX_PREPROCESS_WAIT_S } from '../config.ts';
import { loadSnapshot, segmentationOf, type SegLookup } from '../edition/freeze.ts';
import type { Clock, Db, Ms, TextPipeline } from '../types.ts';
import { JEV_MAX_ATTEMPTS, JEV_UNSAFE_INPUT } from './jevWorker.ts';
import type { FocusWorker } from './loop.ts';
import { toRaw } from './shared.ts';

// Waiting for preprocessing before the editor input is frozen (korekce po vydání č. 1, part A). The snapshot of a build is
// fixed; its messages should reach the editor with their Jev classification and, for multi-topic newsletters, with the T22/C
// segmentation. The wait focuses both workers on the snapshot and drives their passes until every message is settled or the
// wait limit (PREPROCESS_WAIT_S, at most 120 s, within the 600 s build deadline) expires. After that the existing fallback
// applies unchanged (the editor gets the whole body with a fallback reason). Nothing here changes what the editor sees for a
// settled message; it only decides how long to wait.
//
// A message is settled when nothing more will happen to it within the build:
//  - Jev: an ok result, attempts exhausted, the input refused as unsafe, Jev disabled, or content not 'ok';
//  - segmentation (only Newsletter ∧ multiple_topics = Ano): a cached outcome for its exact input and configuration, or a
//    reason the editor gets it whole anyway (leak, not segmentable).

export { MAX_PREPROCESS_WAIT_S };
export const PREPROCESS_POLL_MS = 2_000;

export interface PreprocessCounts {
  messages: number;
  jevOk: number;
  jevFailed: number;          // attempts exhausted or unsafe input: no classification for this build
  jevPending: number;
  segCandidates: number;      // Newsletter ∧ Ano
  segDone: number;            // cached outcome (ok, invalid or error) or not segmentable
  segPending: number;
}

export interface PreprocessReport {
  waitMs: number;
  limitMs: number;
  timedOut: boolean;          // the limit (or the build deadline) expired with unsettled messages
  aborted: boolean;           // the build stopped waiting (deadline, lost ownership)
  paused: boolean;            // a worker paused (budget or policy denied): waiting longer cannot help, stopped early
  passes: number;
  atStart: PreprocessCounts;
  atFreeze: PreprocessCounts;
  unsettled: number[];        // ref_n of the messages still unsettled when the wait ended
}

export interface Preprocessor {
  state(buildId: number): { counts: PreprocessCounts; unsettled: Array<{ n: number; seq: number }> };
  settle(buildId: number, o: { maxWaitMs: number; deadlineAt: Ms; signal?: AbortSignal }): Promise<PreprocessReport>;
}

export interface PreprocessorDeps {
  db: Db;
  clock: Clock;
  pipeline: Pick<TextPipeline, 'prepare' | 'segmenterInput' | 'checkCuts' | 'isAuthSubject'>;
  jevWorker: FocusWorker;
  segWorker: FocusWorker;
  jevEnabled: boolean;
  pollMs?: number;
}

export function createPreprocessor(d: PreprocessorDeps): Preprocessor {
  const { db, clock } = d;
  const pollMs = d.pollMs ?? PREPROCESS_POLL_MS;
  const lookup = (i: string, c: string) => db.get<SegLookup>(
    'SELECT status, cuts_json FROM segmentations WHERE input_sha256 = ? AND config_sha256 = ?', i, c);

  function state(buildId: number) {
    const rows = loadSnapshot(db, buildId);
    const jevMeta = new Map(db.all<{ seq: number; attempts: number; unsafe: number }>(
      `SELECT b.message_seq AS seq,
              (SELECT count(*) FROM jev_results j WHERE j.message_seq = b.message_seq) AS attempts,
              EXISTS (SELECT 1 FROM jev_results j JOIN model_calls c ON c.id = j.call_id
                       WHERE j.message_seq = b.message_seq AND c.error = ?) AS unsafe
         FROM build_messages b WHERE b.build_id = ?`, JEV_UNSAFE_INPUT, buildId,
    ).map((r) => [r.seq, r]));
    const counts: PreprocessCounts = { messages: rows.length, jevOk: 0, jevFailed: 0, jevPending: 0, segCandidates: 0, segDone: 0, segPending: 0 };
    const unsettled: Array<{ n: number; seq: number }> = [];
    for (const r of rows) {
      if (r.content_status !== 'ok') continue;                       // fallback content_failed; nothing to wait for
      const hasJev = r.jev_type !== null || r.jev_multi !== null;
      if (!hasJev) {
        const m = jevMeta.get(r.seq);
        if (!d.jevEnabled || (m && (m.attempts >= JEV_MAX_ATTEMPTS || m.unsafe))) counts.jevFailed++;
        else {
          counts.jevPending++;
          unsettled.push({ n: r.ref_n, seq: r.seq });
        }
        continue;
      }
      counts.jevOk++;
      if (!(r.jev_type === 'Newsletter' && r.jev_multi === 'Ano')) continue;
      counts.segCandidates++;
      // Exactly the decision of the freeze phase (same preparation, same cache lookup).
      const raw = toRaw(r);
      const prepared = d.pipeline.prepare(raw, { isAuth: d.pipeline.isAuthSubject(raw.subject) });   // type is Newsletter here
      const seg = segmentationOf(d.pipeline, lookup, raw, prepared, { type: r.jev_type, multi: r.jev_multi });
      if (seg.fallback === 'seg_pending') {
        counts.segPending++;
        unsettled.push({ n: r.ref_n, seq: r.seq });
      } else {
        counts.segDone++;
      }
    }
    return { counts, unsettled };
  }

  // Resolves when p settles, the instant `until` passes or the signal aborts; never rejects.
  function within(p: Promise<unknown>, until: Ms, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const h = clock.setTimeout(done, Math.max(0, until - clock.now()));
      function done() {
        clock.clearTimeout(h);
        signal?.removeEventListener('abort', done);
        resolve();
      }
      signal?.addEventListener('abort', done, { once: true });
      p.then(done, done);
    });
  }

  async function settle(buildId: number, o: { maxWaitMs: number; deadlineAt: Ms; signal?: AbortSignal }): Promise<PreprocessReport> {
    const t0 = clock.now();
    const limitMs = Math.max(0, Math.min(o.maxWaitMs, MAX_PREPROCESS_WAIT_S * 1000));
    const until = Math.min(t0 + limitMs, o.deadlineAt);
    let s = state(buildId);
    const atStart = s.counts;
    let passes = 0;
    let paused = false;
    if (s.unsettled.length && clock.now() < until && !o.signal?.aborted) {
      const seqs = db.all<{ seq: number }>('SELECT message_seq AS seq FROM build_messages WHERE build_id = ?', buildId).map((r) => r.seq);
      const release = [d.jevWorker.focus(seqs), d.segWorker.focus(seqs)];
      try {
        while (s.unsettled.length && clock.now() < until && !o.signal?.aborted) {
          const before = JSON.stringify(s.counts);
          // Jev first: segmentation candidates exist only after classification.
          await within(d.jevWorker.runOnce().then(() => d.segWorker.runOnce()), until, o.signal);
          passes++;
          s = state(buildId);
          // Budget or policy denied: every further pass would only record another refused call. Stop waiting; the
          // existing fallback applies. Otherwise no progress (e.g. a pass already running elsewhere): wait a little.
          const stuck = s.unsettled.length > 0 && JSON.stringify(s.counts) === before;
          if (stuck && (d.jevWorker.lastPaused() || d.segWorker.lastPaused())) {
            paused = true;
            break;
          }
          if (stuck) {
            await within(new Promise(() => {}), Math.min(until, clock.now() + pollMs), o.signal);
            s = state(buildId);
          }
        }
      } finally {
        for (const r of release) r();
      }
    }
    return {
      waitMs: clock.now() - t0, limitMs, passes,
      timedOut: s.unsettled.length > 0 && !o.signal?.aborted && !paused,
      aborted: !!o.signal?.aborted, paused,
      atStart, atFreeze: s.counts, unsettled: s.unsettled.map((u) => u.n),
    };
  }

  return { state, settle };
}
