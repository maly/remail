import type { FrozenOrModel } from '../config.ts';
import { isUniqueViolation } from '../db.ts';
import { parseSourceRef } from '../edition/assemble.ts';
import { getBuild, IntegrityError, labelOf, type BuildRow } from '../edition/freeze.ts';
import type { ReadableArtifacts } from '../edition/publish.ts';
import { readBuildManifest, readBuildView } from '../edition/queries.ts';
import { EngineError } from '../errors.ts';
import type {
  ApplyProblem, ApplyResultDto, CalibrationConclusion, CalibrationFeedbackDto, CalibrationProposalDto, CalibrationRunDto,
  CalibrationRunStatus, Clock, Db, EditionView, EventBus, FeedbackState, InputManifest, ModelRunner, PolicyDoc,
  PolicyOverviewDto, PolicyService, PolicyVersionDto, PolicyVersionRef, PolicyVersionTextDto, ProposalStatus, TextPipeline,
} from '../types.ts';
import {
  analystInput, CALIBRATE_PROMPT_SHA256, CALIBRATE_PROMPT_VERSION, calibrateBody, CONCLUSIONS, type FeedbackRow,
} from './input.ts';
import {
  activeRow, buildVersions, insertVersion, placeholderCounts, placeholdersOk, refOf, seedPolicy, verifiedText, versionRow,
  REVERT_BLOCKED, type VersionRow,
} from './store.ts';

// V0.2 "Kalibrace redakce" (zadání .devdoc/ReMail_V0.2_Kalibrace_redakce_zadani.md, návrh …_navrh.md §4–§7): the reader
// evaluates collected feedback inside ReMail.
//
// - analyze() is the reader's explicit click: one analyst call (kind 'calibrate', the editor's model through the runner:
//   policy, ZDR, the shared daily budget, artifacts) runs in the background; at most one at a time. The analyst only
//   produces rows (verdicts and proposals); it never changes a policy document.
// - Proposals are validated against the version the analysis saw: exact original passage occurring exactly once,
//   target allowed by the verdicts, placeholders untouched, never a repetition of a rejected proposal of the same feedback.
// - accept / unaccept / edit / reject / rebase are the reader's decisions; apply() creates new immutable versions of the
//   touched documents (all-or-nothing, never stale or conflicting proposals); revert() creates a new version with the
//   text of an older one. Builds pin the active versions at their start (policy/store.ts pinActive).
// - The lifecycle of a feedback (unanalyzed / analyzed / closed) is computed from verdicts and proposals, never stored.
// - Restart: a run left 'running' by an earlier process is failed ('interrupted').

export const CALIBRATE_TIMEOUT_S = 600;
export const MAX_FEEDBACK_PER_RUN = 40;
const MAX_PROPOSALS = 30;
const MAX_EDIT = 100_000;
const MAX_REASON = 1_000;
const MAX_TEXT = 4_000;

export interface PolicyDeps {
  db: Db;
  clock: Clock;
  bootId: string;
  artifacts: ReadableArtifacts;
  events: EventBus;
  runner: Pick<ModelRunner, 'runOpenRouter'>;
  pipeline: Pick<TextPipeline, 'prepare'>;
  model: FrozenOrModel;                    // config.models.analyst
  frozenDir?: string;                      // seed source (default engine/frozen)
  timeoutS?: number;
  maxFeedback?: number;
  onError?(e: unknown): void;
}

export interface EnginePolicyService extends PolicyService {
  whenIdle(): Promise<void>;
  stop(): Promise<void>;
}

interface RunRow { id: number; status: CalibrationRunStatus; error: string | null; summary: string | null; call_id: number | null;
  analyst_prompt: string; analyst_prompt_sha256: string; prompt_version_id: number; profile_version_id: number;
  feedback_ids_json: string; discarded_json: string | null; input_path: string | null; input_sha256: string | null;
  boot_id: string; created_at: number; finished_at: number | null }
interface VerdictRow { run_id: number; feedback_id: number; conclusion: CalibrationConclusion; reason: string;
  confirmed_at: number | null; dismissed_at: number | null }
interface ProposalRow { id: number; run_id: number; doc: PolicyDoc; base_version_id: number; title: string; rationale: string;
  original: string; proposed: string; edited: string | null; benefit: string; risks: string; status: ProposalStatus;
  reject_reason: string | null; decided_at: number | null; applied_version_id: number | null; rebased_from: number | null;
  created_at: number; updated_at: number }

// ── validation of the analyst's output (pure) ──

export interface ValidatedProposal { doc: PolicyDoc; title: string; rationale: string; feedbackIds: number[]; original: string;
  proposed: string; benefit: string; risks: string }
export type ValidatedAnalysis = { ok: false; reason: string } | { ok: true; summary: string;
  verdicts: Array<{ feedbackId: number; conclusion: CalibrationConclusion; reason: string }>;
  proposals: ValidatedProposal[]; discarded: Array<{ title: string; reason: string }> };
export interface ValidationCtx {
  feedbackIds: number[];
  base: Record<PolicyDoc, string>;                                        // texts of the versions the analysis saw
  rejected: Array<{ doc: PolicyDoc; original: string; texts: string[]; feedbackIds: number[] }>;
}

export const normalizeWs = (s: string): string => s.replace(/\s+/g, ' ').trim();
const occurrences = (text: string, part: string): number => {
  if (!part) return 0;
  let n = 0;
  for (let i = text.indexOf(part); i >= 0; i = text.indexOf(part, i + 1)) n++;
  return n;
};
const str = (v: unknown, max: number): string | null => (typeof v === 'string' ? v.trim().slice(0, max) : null);
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;

export function validateAnalysis(o: unknown, ctx: ValidationCtx): ValidatedAnalysis {
  const bad = (reason: string) => ({ ok: false as const, reason });
  if (!o || typeof o !== 'object' || Array.isArray(o)) return bad('output is not an object');
  const x = o as Record<string, unknown>;
  const summary = str(x.summary, MAX_TEXT);
  if (summary === null || !Array.isArray(x.feedback) || !Array.isArray(x.proposals)) return bad('output does not match the schema');

  const wanted = new Set(ctx.feedbackIds);
  const verdicts = new Map<number, { feedbackId: number; conclusion: CalibrationConclusion; reason: string }>();
  for (const v of x.feedback as unknown[]) {
    const r = (v ?? {}) as Record<string, unknown>;
    const reason = str(r.reason, MAX_TEXT);
    if (!isId(r.feedback_id) || !CONCLUSIONS.includes(r.conclusion as CalibrationConclusion) || reason === null) return bad('invalid verdict');
    if (!wanted.has(r.feedback_id)) return bad('verdict for a feedback outside the input');
    if (verdicts.has(r.feedback_id)) return bad('duplicate verdict');
    verdicts.set(r.feedback_id, { feedbackId: r.feedback_id, conclusion: r.conclusion as CalibrationConclusion, reason });
  }
  if (verdicts.size !== wanted.size) return bad('missing verdict');

  const proposals: ValidatedProposal[] = [];
  const discarded: Array<{ title: string; reason: string }> = [];
  const seen = new Set<string>();
  for (const p of x.proposals as unknown[]) {
    const r = (p ?? {}) as Record<string, unknown>;
    const title = str(r.title, 300) || '(bez názvu)';
    const drop = (reason: string) => { discarded.push({ title, reason }); };
    const doc = r.target === 'profile' || r.target === 'prompt' ? r.target : null;
    const rationale = str(r.rationale, MAX_TEXT);
    const benefit = str(r.expected_benefit, MAX_TEXT);
    const risks = str(r.risks, MAX_TEXT);
    const original = typeof r.original === 'string' ? r.original : null;
    const proposed = typeof r.proposed === 'string' ? r.proposed : null;
    if (!doc || rationale === null || benefit === null || risks === null || original === null || proposed === null ||
        !Array.isArray(r.feedback_ids)) {
      drop('návrh neodpovídá schématu');
      continue;
    }
    if (proposals.length >= MAX_PROPOSALS) {
      drop('příliš mnoho návrhů v jedné analýze');
      continue;
    }
    const fids = [...new Set((r.feedback_ids as unknown[]).filter(isId))];
    if (!fids.length || fids.length !== (r.feedback_ids as unknown[]).length || fids.some((f) => !wanted.has(f))) {
      drop('neodkazuje na zpětnou vazbu této analýzy');
      continue;
    }
    const allowed = (c: CalibrationConclusion) => c === 'both' || c === doc;
    const refused = fids.find((f) => !allowed(verdicts.get(f)!.conclusion));
    if (refused !== undefined) {
      drop(`cílový dokument neodpovídá závěru zpětné vazby #${refused}`);
      continue;
    }
    if (!original.trim()) {
      drop('prázdné původní znění');
      continue;
    }
    const n = occurrences(ctx.base[doc], original);
    if (n !== 1) {
      drop(n === 0 ? 'původní znění se v dokumentu nenachází přesně' : 'původní znění se v dokumentu vyskytuje vícekrát');
      continue;
    }
    if (proposed === original || normalizeWs(proposed) === normalizeWs(original)) {
      drop('navržené znění se od původního neliší');
      continue;
    }
    if (placeholderCounts(original) !== placeholderCounts(proposed)) {
      drop('mění technické značky {{kontext}} nebo {{profil}}');
      continue;
    }
    const key = `${doc}\u0000${normalizeWs(original)}\u0000${normalizeWs(proposed)}`;
    const repeated = ctx.rejected.some((j) => j.doc === doc && normalizeWs(j.original) === normalizeWs(original) &&
      j.texts.some((t) => normalizeWs(t) === normalizeWs(proposed)) && j.feedbackIds.some((f) => fids.includes(f)));
    if (repeated) {
      drop('opakuje dříve zamítnutý návrh');
      continue;
    }
    if (seen.has(key)) {
      drop('duplicitní návrh');
      continue;
    }
    seen.add(key);
    proposals.push({ doc, title, rationale, feedbackIds: fids, original, proposed, benefit, risks });
  }
  return { ok: true, summary, verdicts: ctx.feedbackIds.map((f) => verdicts.get(f)!), proposals, discarded };
}

// Technical error code of a model call that produced no analysis (never model or mail text).
function errorOf(status: string): string {
  switch (status) {
    case 'budget_denied': return 'budget_exhausted';
    case 'policy_denied': return 'policy_denied';
    case 'timeout': return 'timeout';
    case 'aborted': case 'late': return 'aborted';
    case 'truncated': case 'invalid_json': return 'invalid_output';
    default: return 'model_error';
  }
}

const plainTitle = (segs: Array<{ t: string; v?: string; label?: string }>): string =>
  segs.map((s) => (s.t === 'text' ? s.v ?? '' : s.label || '[URL]')).join('').replace(/\s+/g, ' ').trim();

export function createPolicyService(d: PolicyDeps): EnginePolicyService {
  const { db, clock, events } = d;
  const timeoutMs = (d.timeoutS ?? CALIBRATE_TIMEOUT_S) * 1000;
  const maxFeedback = d.maxFeedback ?? MAX_FEEDBACK_PER_RUN;
  let current: { ctl: AbortController; done: Promise<void> } | null = null;
  let stopping = false;

  seedPolicy(db, clock.now(), d.frozenDir);
  db.run("UPDATE calibration_runs SET status = 'failed', error = 'interrupted', finished_at = ? WHERE status = 'running' AND boot_id != ?",
    clock.now(), d.bootId);

  const emit = (what: 'analysis' | 'proposal' | 'version' | 'feedback') => events.emit({ type: 'policy_changed', data: { what } });

  // ── reads ──

  function active(doc: PolicyDoc): VersionRow {
    const r = activeRow(db, doc);
    if (!r) throw new EngineError('conflict', 'policy versions are not seeded');
    return r;
  }

  function versionDtos(): PolicyVersionDto[] {
    const act = { prompt: activeRow(db, 'prompt')?.id, profile: activeRow(db, 'profile')?.id };
    const links = db.all<{ version_id: number; proposal_id: number }>('SELECT version_id, proposal_id FROM policy_version_proposals ORDER BY proposal_id');
    const fb = db.all<{ proposal_id: number; feedback_id: number }>('SELECT proposal_id, feedback_id FROM calibration_proposal_feedback ORDER BY feedback_id');
    return db.all<Omit<VersionRow, 'text'>>(
      'SELECT id, doc, label, sha256, parent_id, origin, frozen_file, revert_of, created_at FROM policy_versions ORDER BY id DESC')
      .map((r) => {
        const proposalIds = links.filter((l) => l.version_id === r.id).map((l) => l.proposal_id);
        const feedbackIds = [...new Set(fb.filter((f) => proposalIds.includes(f.proposal_id)).map((f) => f.feedback_id))].sort((a, b) => a - b);
        return { id: r.id, doc: r.doc, label: r.label, sha256: r.sha256, parentId: r.parent_id, origin: r.origin,
          frozenFile: r.frozen_file, revertOf: r.revert_of, createdAt: r.created_at, active: act[r.doc] === r.id,
          revertable: act[r.doc] !== r.id && !(r.frozen_file && REVERT_BLOCKED.has(r.frozen_file)), proposalIds, feedbackIds };
      });
  }

  function versionText(id: number): PolicyVersionTextDto {
    const r = versionRow(db, id);
    if (!r) throw new EngineError('not_found', 'version not found');
    return { ...versionDtos().find((v) => v.id === id)!, text: r.text };
  }

  const refById = (id: number): PolicyVersionRef => {
    const r = db.get<VersionRow>('SELECT id, doc, label FROM policy_versions WHERE id = ?', id)!;
    return refOf(r);
  };

  function proposalDto(r: ProposalRow, activeIds?: Record<PolicyDoc, number | undefined>): CalibrationProposalDto {
    const act = activeIds ?? { prompt: activeRow(db, 'prompt')?.id, profile: activeRow(db, 'profile')?.id };
    const feedbackIds = db.all<{ feedback_id: number }>(
      'SELECT feedback_id FROM calibration_proposal_feedback WHERE proposal_id = ? ORDER BY feedback_id', r.id).map((x) => x.feedback_id);
    return { id: r.id, runId: r.run_id, doc: r.doc, baseVersion: refById(r.base_version_id), title: r.title, rationale: r.rationale,
      feedbackIds, original: r.original, proposed: r.proposed, edited: r.edited, benefit: r.benefit, risks: r.risks, status: r.status,
      stale: (r.status === 'pending' || r.status === 'accepted') && act[r.doc] !== r.base_version_id,
      createdAt: r.created_at, decidedAt: r.decided_at, rejectReason: r.reject_reason, appliedVersionId: r.applied_version_id };
  }

  function proposalRow(id: number): ProposalRow {
    const r = Number.isInteger(id) && id > 0 ? db.get<ProposalRow>('SELECT * FROM calibration_proposals WHERE id = ?', id) : undefined;
    if (!r) throw new EngineError('not_found', 'proposal not found');
    return r;
  }

  // The lifecycle of every feedback (návrh §4), computed from verdicts and proposals.
  function lifecycle() {
    const valid = new Map<number, VerdictRow>();
    for (const v of db.all<VerdictRow>(
      `SELECT v.* FROM calibration_verdicts v JOIN calibration_runs r ON r.id = v.run_id
        WHERE r.status = 'ok' AND v.dismissed_at IS NULL ORDER BY v.run_id`)) valid.set(v.feedback_id, v);
    const links = db.all<{ feedback_id: number; proposal_id: number; status: ProposalStatus; run_id: number }>(
      `SELECT pf.feedback_id, pf.proposal_id, p.status, p.run_id FROM calibration_proposal_feedback pf
         JOIN calibration_proposals p ON p.id = pf.proposal_id ORDER BY pf.proposal_id`);
    const ids = db.all<{ id: number }>('SELECT id FROM feedback ORDER BY id').map((r) => r.id);
    const out = new Map<number, { state: FeedbackState; verdict: VerdictRow | null; proposalIds: number[]; analyzable: boolean }>();
    for (const id of ids) {
      const mine = links.filter((l) => l.feedback_id === id);
      const v = valid.get(id) ?? null;
      let state: FeedbackState;
      if (!v) state = 'unanalyzed';
      else if (v.conclusion === 'no_change' && v.confirmed_at !== null) state = 'closed';
      else {
        const ofRun = mine.filter((l) => l.run_id === v.run_id);
        state = ofRun.length > 0 && ofRun.every((l) => l.status === 'applied' || l.status === 'rejected') ? 'closed' : 'analyzed';
      }
      const open = mine.some((l) => l.status === 'pending' || l.status === 'accepted');
      const analyzable = state === 'unanalyzed' ||
        (state === 'analyzed' && !open && !(v!.conclusion === 'no_change' && v!.confirmed_at === null));
      out.set(id, { state, verdict: v, proposalIds: mine.map((l) => l.proposal_id), analyzable });
    }
    return out;
  }

  function feedbackDtos(only?: number): CalibrationFeedbackDto[] {
    const life = lifecycle();
    const rows = db.all<FeedbackRow>(
      `SELECT id, build_id, type, item_id, source_ref, comment, created_at FROM feedback ${only ? 'WHERE id = ?' : ''} ORDER BY id DESC`,
      ...(only ? [only] : []));
    const editions = new Map<number, { b: BuildRow; view: EditionView | null; manifest: InputManifest | null;
      versions: { prompt: PolicyVersionRef | null; profile: PolicyVersionRef | null } }>();
    const edition = (id: number) => {
      if (!editions.has(id)) {
        const b = getBuild(db, id)!;
        const read = <T>(f: () => T): T | null => { try { return f(); } catch { return null; } };
        editions.set(id, { b, view: b.view_sha256 ? read(() => readBuildView(d.artifacts, b)) : null,
          manifest: b.input_sha256 ? read(() => readBuildManifest(d.artifacts, b)) : null, versions: buildVersions(db, d.artifacts, b) });
      }
      return editions.get(id)!;
    };
    return rows.map((f) => {
      const e = edition(f.build_id);
      const l = life.get(f.id)!;
      const item = f.item_id ? e.view?.sections.flatMap((s) => s.items).find((it) => it.id === f.item_id) : undefined;
      const no = f.item_id ? db.get<{ no: number }>('SELECT no FROM item_numbers WHERE build_id = ? AND item_id = ?', f.build_id, f.item_id)?.no : undefined;
      const ref = f.source_ref ? parseSourceRef(f.source_ref) : null;
      const src = ref ? e.manifest?.refs.find((r) => r.n === ref.n) : undefined;
      return {
        id: f.id, editionId: f.build_id, editionLabel: labelOf(e.b.trigger, e.b.slot_utc), publishedAt: e.b.published_at,
        type: f.type, comment: f.comment, createdAt: f.created_at,
        itemId: f.item_id, itemNo: no ?? null, itemTitle: item ? plainTitle(item.title) : null,
        sourceRef: f.source_ref, sourceSubject: src ? src.subject.replace(/\[URL[0-9]+\]/g, '[URL]') : null,
        promptVersion: e.versions.prompt, profileVersion: e.versions.profile,
        state: l.state,
        verdict: l.verdict ? { runId: l.verdict.run_id, conclusion: l.verdict.conclusion, reason: l.verdict.reason, confirmedAt: l.verdict.confirmed_at } : null,
        proposalIds: l.proposalIds,
      };
    });
  }

  function feedbackDto(id: number): CalibrationFeedbackDto {
    const dto = Number.isInteger(id) && id > 0 ? feedbackDtos(id)[0] : undefined;
    if (!dto) throw new EngineError('not_found', 'feedback not found');
    return dto;
  }

  function runDtos(): CalibrationRunDto[] {
    const rows = db.all<RunRow & { c_model: string | null; c_served: string | null; c_cost: number | null; c_start: number | null;
      c_end: number | null; c_in: number | null; c_out: number | null }>(
      `SELECT r.*, c.model AS c_model, c.served_model AS c_served, c.cost_micro AS c_cost, c.started_at AS c_start,
              c.finished_at AS c_end, c.input_tokens AS c_in, c.output_tokens AS c_out
         FROM calibration_runs r LEFT JOIN model_calls c ON c.id = r.call_id ORDER BY r.id DESC`);
    return rows.map((r) => ({
      id: r.id, status: r.status, error: r.error, summary: r.summary, createdAt: r.created_at, finishedAt: r.finished_at,
      analystPrompt: r.analyst_prompt, promptVersion: refById(r.prompt_version_id), profileVersion: refById(r.profile_version_id),
      feedbackIds: JSON.parse(r.feedback_ids_json) as number[],
      proposalIds: db.all<{ id: number }>('SELECT id FROM calibration_proposals WHERE run_id = ? ORDER BY id', r.id).map((x) => x.id),
      discarded: r.discarded_json ? JSON.parse(r.discarded_json) as Array<{ title: string; reason: string }> : [],
      model: r.c_served ?? r.c_model, costUsd: r.c_cost !== null ? r.c_cost / 1_000_000 : null,
      latencyMs: r.c_start !== null && r.c_end !== null ? r.c_end - r.c_start : null, inputTokens: r.c_in, outputTokens: r.c_out,
    }));
  }

  // ── analysis ──

  async function execute(runId: number, ids: number[], base: { prompt: VersionRow; profile: VersionRow }, ctl: AbortController): Promise<void> {
    const fail = (error: string, callId?: number) => {
      db.run(`UPDATE calibration_runs SET status = 'failed', error = ?, call_id = coalesce(?, call_id), finished_at = ?
               WHERE id = ? AND status = 'running'`, error, callId ?? null, clock.now(), runId);
    };
    try {
      const rows = db.all<FeedbackRow>(
        `SELECT id, build_id, type, item_id, source_ref, comment, created_at FROM feedback WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids);
      const input = analystInput({ db, artifacts: d.artifacts, pipeline: d.pipeline }, rows, base);
      const ref = d.artifacts.writeText(`calibration/${runId}/input.md`, input.user);
      db.run('UPDATE calibration_runs SET input_path = ?, input_sha256 = ? WHERE id = ?', ref.path, ref.sha256, runId);
      const body = calibrateBody(input.user, d.model);
      const signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(timeoutMs)]);
      const out = await d.runner.runOpenRouter('calibrate', body, { signal, artifactDir: `calibration/${runId}/calls/{call}` });
      db.run('UPDATE calibration_runs SET call_id = ? WHERE id = ?', out.callId, runId);
      if (out.status !== 'ok') {
        fail(errorOf(out.status), out.callId);
        return;
      }
      const rejected = db.all<{ id: number; doc: PolicyDoc; original: string; proposed: string; edited: string | null }>(
        `SELECT p.id, p.doc, p.original, p.proposed, p.edited FROM calibration_proposals p WHERE p.status = 'rejected'
            AND p.id IN (SELECT proposal_id FROM calibration_proposal_feedback WHERE feedback_id IN (${ids.map(() => '?').join(',')}))`, ...ids)
        .map((p) => ({ doc: p.doc, original: p.original, texts: p.edited !== null ? [p.proposed, p.edited] : [p.proposed],
          feedbackIds: db.all<{ feedback_id: number }>('SELECT feedback_id FROM calibration_proposal_feedback WHERE proposal_id = ?', p.id)
            .map((x) => x.feedback_id) }));
      const v = validateAnalysis(out.output, { feedbackIds: ids, base: { prompt: base.prompt.text, profile: base.profile.text }, rejected });
      if (!v.ok) {
        fail('invalid_output', out.callId);
        return;
      }
      const now = clock.now();
      db.tx(() => {
        const st = db.get<{ status: string }>('SELECT status FROM calibration_runs WHERE id = ?', runId)?.status;
        if (st !== 'running') return;
        for (const x of v.verdicts) {
          db.run('INSERT INTO calibration_verdicts (run_id, feedback_id, conclusion, reason) VALUES (?, ?, ?, ?)',
            runId, x.feedbackId, x.conclusion, x.reason);
        }
        for (const p of v.proposals) {
          const pid = db.run(`INSERT INTO calibration_proposals (run_id, doc, base_version_id, title, rationale, original, proposed,
                                benefit, risks, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
            runId, p.doc, base[p.doc].id, p.title, p.rationale, p.original, p.proposed, p.benefit, p.risks, now, now).lastInsertRowid;
          for (const f of p.feedbackIds) db.run('INSERT INTO calibration_proposal_feedback (proposal_id, feedback_id) VALUES (?, ?)', pid, f);
        }
        db.run(`UPDATE calibration_runs SET status = 'ok', error = NULL, summary = ?, discarded_json = ?, finished_at = ? WHERE id = ?`,
          v.summary, JSON.stringify(v.discarded), now, runId);
      });
    } catch (e) {
      d.onError?.(e);
      try { fail('internal'); } catch { /* the next start marks it interrupted */ }
    } finally {
      emit('analysis');
    }
  }

  function analyze(): { runId: number } {
    if (stopping) throw new EngineError('unavailable', 'shutting down');
    if (current || db.get("SELECT 1 AS x FROM calibration_runs WHERE status = 'running'")) throw new EngineError('busy', 'an analysis is running');
    const ids = [...lifecycle()].filter(([, l]) => l.analyzable).map(([id]) => id).slice(0, maxFeedback);
    if (!ids.length) throw new EngineError('bad_request', 'no feedback to analyze');
    const base = { prompt: active('prompt'), profile: active('profile') };
    try {
      verifiedText(base.prompt);
      verifiedText(base.profile);
    } catch (e) {
      if (e instanceof IntegrityError) throw new EngineError('conflict', 'policy version integrity check failed');
      throw e;
    }
    let runId: number;
    try {
      runId = db.run(`INSERT INTO calibration_runs (status, analyst_prompt, analyst_prompt_sha256, prompt_version_id, profile_version_id,
                        feedback_ids_json, boot_id, created_at) VALUES ('running', ?, ?, ?, ?, ?, ?, ?)`,
        CALIBRATE_PROMPT_VERSION, CALIBRATE_PROMPT_SHA256, base.prompt.id, base.profile.id, JSON.stringify(ids), d.bootId, clock.now(),
      ).lastInsertRowid;
    } catch (e) {
      if (isUniqueViolation(e)) throw new EngineError('busy', 'an analysis is running');
      throw e;
    }
    emit('analysis');
    const ctl = new AbortController();
    const run = { ctl, done: Promise.resolve() };
    run.done = execute(runId, ids, base, ctl).finally(() => { if (current === run) current = null; });
    current = run;
    return { runId };
  }

  // ── decisions ──

  function decidable(r: ProposalRow): void {
    if (r.status !== 'pending' && r.status !== 'accepted') throw new EngineError('conflict', 'proposal already decided');
  }

  function changed<T>(what: 'proposal' | 'feedback' | 'version', v: T): T {
    emit(what);
    return v;
  }

  function setStatus(id: number, from: ProposalStatus[], to: ProposalStatus): CalibrationProposalDto {
    const r = proposalRow(id);
    decidable(r);
    if (r.status !== to) {
      if (!from.includes(r.status)) throw new EngineError('conflict', 'invalid proposal state');
      db.run('UPDATE calibration_proposals SET status = ?, updated_at = ? WHERE id = ?', to, clock.now(), id);
    }
    return changed('proposal', proposalDto(proposalRow(id)));
  }

  function apply(ids: number[]): ApplyResultDto {
    if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every(isId)) throw new EngineError('bad_request', 'invalid proposalIds');
    const unique = [...new Set(ids)];
    const res = db.tx((): ApplyResultDto => {
      const rows = unique.map(proposalRow);
      const problems: ApplyProblem[] = [];
      const plan = new Map<PolicyDoc, { base: VersionRow; text: string; items: Array<{ r: ProposalRow; start: number; end: number; next: string }> }>();
      for (const r of rows) {
        if (r.status !== 'accepted') {
          problems.push({ proposalId: r.id, reason: 'not_accepted' });
          continue;
        }
        const base = active(r.doc);
        if (base.id !== r.base_version_id) {
          problems.push({ proposalId: r.id, reason: 'stale' });
          continue;
        }
        let text: string;
        try {
          text = verifiedText(base);
        } catch (e) {
          if (e instanceof IntegrityError) throw new EngineError('conflict', 'policy version integrity check failed');
          throw e;
        }
        if (occurrences(text, r.original) !== 1) {
          problems.push({ proposalId: r.id, reason: 'not_found_in_base' });
          continue;
        }
        const start = text.indexOf(r.original);
        const p = plan.get(r.doc) ?? { base, text, items: [] };
        p.items.push({ r, start, end: start + r.original.length, next: r.edited ?? r.proposed });
        plan.set(r.doc, p);
      }
      const results = new Map<PolicyDoc, string>();
      for (const [doc, p] of plan) {
        // Overlapping or touching passages of one document conflict: neither is applied.
        let conflict = false;
        for (const a of p.items) {
          for (const b of p.items) {
            if (a !== b && a.start <= b.end && b.start <= a.end) {
              problems.push({ proposalId: a.r.id, reason: 'conflict', withId: b.r.id });
              conflict = true;
              break;
            }
          }
        }
        if (conflict) continue;
        const broken = p.items.filter((i) => placeholderCounts(i.r.original) !== placeholderCounts(i.next));
        let text = p.text;
        for (const i of [...p.items].sort((x, y) => y.start - x.start)) text = text.slice(0, i.start) + i.next + text.slice(i.end);
        if (broken.length || !placeholdersOk(doc, text)) {
          for (const i of broken.length ? broken : p.items) problems.push({ proposalId: i.r.id, reason: 'placeholders' });
          continue;
        }
        if (text === p.text) {
          for (const i of p.items) problems.push({ proposalId: i.r.id, reason: 'no_change' });
          continue;
        }
        results.set(doc, text);
      }
      if (problems.length) return { applied: false, problems };
      const now = clock.now();
      const created: number[] = [];
      for (const [doc, text] of results) {
        const v = insertVersion(db, { doc, text, origin: 'approved', now });
        created.push(v.id);
        for (const i of plan.get(doc)!.items) {
          db.run('INSERT INTO policy_version_proposals (version_id, proposal_id) VALUES (?, ?)', v.id, i.r.id);
          db.run(`UPDATE calibration_proposals SET status = 'applied', applied_version_id = ?, decided_at = ?, updated_at = ? WHERE id = ?`,
            v.id, now, now, i.r.id);
        }
      }
      const all = versionDtos();
      return { applied: true, versions: created.map((id) => all.find((x) => x.id === id)!) };
    });
    if (res.applied) emit('version');
    return res;
  }

  return {
    overview() {
      const act = { prompt: activeRow(db, 'prompt')?.id, profile: activeRow(db, 'profile')?.id };
      const life = lifecycle();
      return {
        active: { prompt: versionText(active('prompt').id), profile: versionText(active('profile').id) },
        versions: versionDtos(),
        feedback: feedbackDtos(),
        proposals: db.all<ProposalRow>('SELECT * FROM calibration_proposals ORDER BY id DESC').map((r) => proposalDto(r, act)),
        runs: runDtos(),
        analyzing: current !== null || !!db.get("SELECT 1 AS x FROM calibration_runs WHERE status = 'running'"),
        analyzable: [...life.values()].filter((l) => l.analyzable).length,
      } satisfies PolicyOverviewDto;
    },

    version(id) {
      if (!Number.isInteger(id) || id <= 0) throw new EngineError('not_found', 'version not found');
      return versionText(id);
    },

    analyze,

    accept: (id) => setStatus(id, ['pending'], 'accepted'),
    unaccept: (id) => setStatus(id, ['accepted'], 'pending'),

    edit(id, text) {
      const r = proposalRow(id);
      decidable(r);
      if (typeof text !== 'string' || !text.trim()) throw new EngineError('bad_request', 'empty text');
      if (text.length > MAX_EDIT) throw new EngineError('bad_request', 'text too long');
      if (text === r.original) throw new EngineError('bad_request', 'text equals the original passage');
      db.run('UPDATE calibration_proposals SET edited = ?, updated_at = ? WHERE id = ?', text, clock.now(), id);
      return changed('proposal', proposalDto(proposalRow(id)));
    },

    reject(id, reason) {
      const r = proposalRow(id);
      decidable(r);
      if (reason !== undefined && reason !== null && typeof reason !== 'string') throw new EngineError('bad_request', 'invalid reason');
      const why = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, MAX_REASON) : null;
      const now = clock.now();
      db.run(`UPDATE calibration_proposals SET status = 'rejected', reject_reason = ?, decided_at = ?, updated_at = ? WHERE id = ?`,
        why, now, now, id);
      emit('feedback');
      return changed('proposal', proposalDto(proposalRow(id)));
    },

    rebase(id) {
      const r = proposalRow(id);
      decidable(r);
      const base = active(r.doc);
      if (base.id === r.base_version_id) return proposalDto(r);
      if (occurrences(base.text, r.original) !== 1) throw new EngineError('conflict', 'original passage not found exactly once in the active version');
      db.run('UPDATE calibration_proposals SET base_version_id = ?, rebased_from = coalesce(rebased_from, ?), updated_at = ? WHERE id = ?',
        base.id, r.base_version_id, clock.now(), id);
      return changed('proposal', proposalDto(proposalRow(id)));
    },

    apply,

    confirmNoChange(feedbackId) {
      const f = feedbackDto(feedbackId);
      const v = lifecycle().get(f.id)?.verdict;
      if (!v || v.conclusion !== 'no_change') throw new EngineError('bad_request', 'no "no change" verdict to confirm');
      if (v.confirmed_at === null) {
        db.run('UPDATE calibration_verdicts SET confirmed_at = ? WHERE run_id = ? AND feedback_id = ?', clock.now(), v.run_id, v.feedback_id);
      }
      return changed('feedback', feedbackDto(f.id));
    },

    reopen(feedbackId) {
      const f = feedbackDto(feedbackId);
      const v = lifecycle().get(f.id)?.verdict;
      if (!v) throw new EngineError('bad_request', 'feedback has no verdict');
      db.run('UPDATE calibration_verdicts SET dismissed_at = ? WHERE run_id = ? AND feedback_id = ?', clock.now(), v.run_id, v.feedback_id);
      return changed('feedback', feedbackDto(f.id));
    },

    revert(versionId) {
      const res = db.tx(() => {
        const v = Number.isInteger(versionId) && versionId > 0 ? versionRow(db, versionId) : undefined;
        if (!v) throw new EngineError('not_found', 'version not found');
        if (v.frozen_file && REVERT_BLOCKED.has(v.frozen_file)) throw new EngineError('bad_request', 'prompt version incompatible with the editor schema');
        const cur = active(v.doc);
        let text: string;
        try {
          text = verifiedText(v);
        } catch (e) {
          if (e instanceof IntegrityError) throw new EngineError('conflict', 'policy version integrity check failed');
          throw e;
        }
        if (v.id === cur.id || text === cur.text) throw new EngineError('bad_request', 'version equals the active version');
        if (!placeholdersOk(v.doc, text)) throw new EngineError('bad_request', 'placeholders');
        const created = insertVersion(db, { doc: v.doc, text, origin: 'revert', revertOf: v.id, now: clock.now() });
        return versionDtos().find((x) => x.id === created.id)!;
      });
      emit('version');
      return res;
    },

    async whenIdle() {
      while (current) await current.done;
    },

    async stop() {
      stopping = true;
      current?.ctl.abort();
      while (current) await current.done;
    },
  };
}
