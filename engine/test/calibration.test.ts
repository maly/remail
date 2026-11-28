import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEngineError } from '../src/errors.ts';
import { FROZEN_MODELS } from '../src/config.ts';
import { ssePayload } from '../src/api/sse.ts';
import { lineDiff, diffText } from '../src/policy/diff.ts';
import { CALIBRATE_PROMPT_SHA256, CALIBRATE_PROMPT_VERSION, CALIBRATE_SYSTEM_PROMPT } from '../src/policy/input.ts';
import { createPolicyService, validateAnalysis, type EnginePolicyService } from '../src/policy/service.ts';
import { seedPolicy, textSha } from '../src/policy/store.ts';
import type { OrRequestBody, PolicyDoc } from '../src/types.ts';
import { call, freePort } from './fakes/http.ts';
import { at, edition, flush, item, testEngine, type Env } from './harness.ts';

// V0.2 "Kalibrace redakce": policy versions (seed, immutability, pinning by builds), the analyst on the reader's click
// (runner, policy, budget, kind 'calibrate', scripted OpenRouter), validation of its proposals, the feedback lifecycle,
// the reader's decisions, all-or-nothing application, revert, restart and the REST API. No network.

const ME = 'jana.kralova@email.example';
const G1 = '18c3f0a9b2d4e5f6';
const G2 = '18c3f0a9b2d4e5f7';
const PROFILE_LINE = 'Preferuji konkrétní výsledky a nové schopnosti nástrojů před esejemi a spekulacemi.';
const PROMPT_LINE = 'Žádná rubrika nemá minimální počet položek.';
type T = Parameters<typeof testEngine>[0];

function policyOf(env: Env, o: { maxFeedback?: number } = {}): EnginePolicyService {
  return createPolicyService({
    db: env.s.db, clock: env.clock, bootId: env.s.bootId, artifacts: env.s.artifacts, events: env.s.events, runner: env.s.runner,
    pipeline: env.pipeline, model: FROZEN_MODELS.analyst, onError: (e) => env.s.errors.push(e), ...o,
  });
}

function deliver(env: Env) {
  env.deliver(ME, { id: G1, internalDate: at('2026-11-26T05:00:00Z'), from: 'Raycast <news@raycast.example>', subject: 'Novinky v Raycastu',
    body: 'Raycast přidal Browser Use: AI může otevírat stránky a vyplňovat formuláře.\nVíce na https://raycast.example/changelog?utm_source=mail' });
  env.deliver(ME, { id: G2, internalDate: at('2026-11-26T05:10:00Z'), from: 'Kickstarter <hello@kickstarter.example>', subject: 'Nová indie hra',
    body: 'Malé studio z Brna vydalo logickou hru o opravě starých počítačů.' });
}

async function publish(env: Env): Promise<number> {
  env.or.push({ content: edition({
    zajimave: [item('Raycast přidal Browser Use', ['#1'], { summary: 'AI v Raycastu nově ovládá prohlížeč.', links: [{ label: 'Poznámky', ref: '[URL1]' }] })],
    dalsi: [item('Studio z Brna vydalo hru', ['#2'])],
  }) });
  const r = await env.run() as { buildId: number };
  return r.buildId;
}

// A published edition with three kinds of feedback; the policy service is created after the build (versions by SHA).
async function setup(t: T) {
  const env = testEngine(t, { accounts: [ME] });
  deliver(env);
  const id = await publish(env);
  const f1 = env.s.feedback.add({ editionId: id, type: 'overrated', itemId: 'zajimave.0', comment: 'Tohle je jen PR, viz https://example.com/x?token=abc' }).id;
  const f2 = env.s.feedback.add({ editionId: id, type: 'missing', sourceRef: '#2', comment: 'Hry mě zajímají.' }).id;
  const f3 = env.s.feedback.add({ editionId: id, type: 'factual_error', itemId: 'dalsi.0' }).id;
  const policy = policyOf(env);
  t.after(() => policy.stop());
  return { env, id, f1, f2, f3, policy };
}

const calBodies = (env: Env): OrRequestBody[] =>
  env.or.bodies.filter((b) => (b.response_format as { json_schema?: { name?: string } }).json_schema?.name === 'calibration');

const prop = (target: PolicyDoc, fids: number[], original: string, proposed: string, title = 'Změna') =>
  ({ target, title, rationale: 'Zdůvodnění.', feedback_ids: fids, original, proposed, expected_benefit: 'Přínos.', risks: 'Rizika.' });
const analysis = (verdicts: Array<[number, string]>, proposals: unknown[] = []) => ({ content: JSON.stringify({
  summary: 'Shrnutí analýzy.', feedback: verdicts.map(([feedback_id, conclusion]) => ({ feedback_id, conclusion, reason: `Důvod ${feedback_id}.` })),
  proposals,
}) });

async function analyzed(policy: EnginePolicyService) {
  const { runId } = policy.analyze();
  await policy.whenIdle();
  return policy.overview().runs.find((r) => r.id === runId)!;
}

const rejects = async (p: () => unknown, code: string) => {
  try {
    await p();
  } catch (e) {
    assert.ok(isEngineError(e), String(e));
    assert.equal((e as { code: string }).code, code);
    return;
  }
  assert.fail(`expected ${code}`);
};

test('seed: frozen files in historical order, active = newest, SHA-256 equal to the frozen files, immutable, idempotent', (t) => {
  const env = testEngine(t, { accounts: [ME] });
  const policy = policyOf(env);
  const o = policy.overview();
  const byDoc = (doc: PolicyDoc) => o.versions.filter((v) => v.doc === doc).map((v) => v.label).reverse();
  assert.deepEqual(byDoc('prompt'), ['editor.system.v2', 'editor.system.v3', 'editor.system.v4', 'editor.system.v5']);
  assert.deepEqual(byDoc('profile'), ['profile-V3', 'profile-V4']);
  assert.equal(o.active.prompt.label, 'editor.system.v5');
  assert.equal(o.active.profile.label, 'profile-V4');
  assert.equal(o.active.prompt.text, env.pipeline.frozen.editorTemplate);
  assert.equal(o.active.prompt.sha256, env.pipeline.versions.promptSha256);
  assert.equal(o.active.profile.sha256, env.pipeline.versions.profileSha256);
  assert.equal(o.active.prompt.origin, 'frozen');
  assert.equal(o.active.prompt.frozenFile, 'editor.system.v5.md');
  const v4 = o.versions.find((v) => v.label === 'editor.system.v4')!;
  assert.equal(o.active.prompt.parentId, v4.id);
  assert.throws(() => env.s.db.run("UPDATE policy_versions SET text = 'x' WHERE id = ?", v4.id), /immutable/);
  assert.throws(() => env.s.db.run('DELETE FROM policy_versions WHERE id = ?', v4.id), /immutable/);
  assert.equal(seedPolicy(env.s.db, env.clock.now()), 0);
  assert.equal(policyOf(env).overview().versions.length, 6);
  assert.equal(o.analyzable, 0);
  assert.equal(o.analyzing, false);
});

test('a build pins the versions at its start: a version approved meanwhile applies only to the next build', async (t) => {
  const env = testEngine(t, { accounts: [ME] });
  const policy = policyOf(env);
  deliver(env);
  const v3 = policy.overview().versions.find((v) => v.label === 'profile-V3')!;
  let reverted: number | null = null;
  env.setHooks({ afterPhase: (_id, phase) => { if (phase === 'sync' && reverted === null) reverted = policy.revert(v3.id).id; } });
  const first = await publish(env);
  assert.ok(reverted);
  const b1 = env.build(first) as unknown as { prompt_version_id: number; profile_version_id: number; status: string };
  assert.equal(b1.status, 'published');
  const o = policy.overview();
  assert.equal(b1.prompt_version_id, o.active.prompt.id);
  assert.equal(b1.profile_version_id, o.versions.find((v) => v.label === 'profile-V4')!.id);
  const sys1 = readFileSync(join(env.dir, 'artifacts', 'builds', String(first), 'system.md'), 'utf8');
  assert.match(sys1, /## Pojmy k vysvětlení/);
  assert.match(sys1, /Uživatelský profil V4/);                           // V4, pinned before the revert

  // The next build uses the new active version (the text of V3, label profile-V5).
  assert.equal(o.active.profile.label, 'profile-V5');
  assert.equal(o.active.profile.origin, 'revert');
  assert.equal(o.active.profile.revertOf, v3.id);
  env.setHooks({});
  env.deliver(ME, { id: '18c3f0a9b2d4e5f8', internalDate: at('2026-11-26T06:00:00Z'), from: 'X <x@x.example>', subject: 'Další', body: 'Text.' });
  env.or.push({ content: edition({ dalsi: [item('Další', ['#1'])] }) });
  const second = (await env.run() as { buildId: number }).buildId;
  const b2 = env.build(second) as unknown as { profile_version_id: number; status: string; input_sha256: string };
  assert.equal(b2.status, 'published');
  assert.equal(b2.profile_version_id, reverted);
  const sys2 = readFileSync(join(env.dir, 'artifacts', 'builds', String(second), 'system.md'), 'utf8');
  assert.match(sys2, /Uživatelský profil V3/);
  assert.doesNotMatch(sys2, /Uživatelský profil V4/);
  const manifest = JSON.parse(readFileSync(join(env.dir, 'artifacts', 'builds', String(second), 'input.json'), 'utf8'));
  assert.equal(manifest.profileSha256, textSha(policy.version(v3.id).text));
  assert.equal(env.s.diag.replay(second).identical, true);
});

test('a tampered pinned version fails the build as integrity_error (start does not fail)', async (t) => {
  const env = testEngine(t, { accounts: [ME] });
  const policy = policyOf(env);
  deliver(env);
  const id = policy.overview().active.profile.id;
  env.s.raw.exec('DROP TRIGGER policy_versions_no_update');
  env.s.db.run("UPDATE policy_versions SET text = text || ' ' WHERE id = ?", id);
  env.or.push({ content: edition({}) });
  const r = await env.run() as { buildId: number };
  const b = env.build(r.buildId);
  assert.equal(b.status, 'failed');
  assert.equal(b.fail_reason, 'integrity_error');
  assert.equal(env.editorCalls(), 0);
});

test('analysis: one call (kind calibrate) with masked input, validated proposals, verdicts and the feedback lifecycle', async (t) => {
  const { env, id, f1, f2, f3, policy } = await setup(t);
  let o = policy.overview();
  assert.equal(o.analyzable, 3);
  assert.deepEqual(o.feedback.map((f) => [f.id, f.state]), [[f3, 'unanalyzed'], [f2, 'unanalyzed'], [f1, 'unanalyzed']]);
  const fb1 = o.feedback.find((f) => f.id === f1)!;
  assert.equal(fb1.itemTitle, 'Raycast přidal Browser Use');
  assert.equal(fb1.editionId, id);
  assert.equal(fb1.promptVersion?.label, 'editor.system.v5');            // matched by the SHA-256 of input.json
  assert.equal(fb1.profileVersion?.label, 'profile-V4');
  assert.equal(o.feedback.find((f) => f.id === f2)!.sourceSubject, 'Nová indie hra');

  env.or.push(analysis([[f1, 'profile'], [f2, 'prompt'], [f3, 'no_change']], [
    prop('profile', [f1], PROFILE_LINE, `${PROFILE_LINE} Firemní PR o vlastních produktech nemá redakční hodnotu.`, 'PR není novinka'),
    prop('prompt', [f1], PROMPT_LINE, `${PROMPT_LINE} Doplněk.`, 'Neodpovídá závěru'),
    prop('profile', [f1], 'Text, který v profilu není.', 'Jiný.', 'Nenalezeno'),
    prop('prompt', [f2], '{{kontext}}', 'Kontext', 'Rozbité značky'),
    prop('prompt', [f2], PROMPT_LINE, `${PROMPT_LINE} Objevné položky zařaď i tehdy, když téma v profilu chybí.`, 'Objevování'),
    prop('prompt', [999], PROMPT_LINE, 'x', 'Cizí zpětná vazba'),
  ]));
  const { runId } = policy.analyze();
  await rejects(() => policy.analyze(), 'busy');
  assert.equal(policy.overview().analyzing, true);
  await policy.whenIdle();
  const run = policy.overview().runs.find((r) => r.id === runId)!;
  assert.equal(run.status, 'ok', String(run.error));
  assert.equal(run.summary, 'Shrnutí analýzy.');
  assert.equal(run.analystPrompt, CALIBRATE_PROMPT_VERSION);
  assert.deepEqual(run.feedbackIds, [f1, f2, f3]);
  assert.equal(run.proposalIds.length, 2);
  assert.deepEqual(run.discarded.map((x) => x.title), ['Neodpovídá závěru', 'Nenalezeno', 'Rozbité značky', 'Cizí zpětná vazba']);
  assert.match(run.discarded[0].reason, /závěru zpětné vazby/);
  assert.equal(run.model, FROZEN_MODELS.analyst.model);
  assert.ok(run.costUsd !== null && run.costUsd > 0);
  assert.equal(run.inputTokens, 1000);
  assert.equal(run.outputTokens, 50);
  assert.ok(run.latencyMs !== null);

  // The request: the analyst model, schema, the system prompt; the input masked, without targets, ids or accounts.
  const [b] = calBodies(env);
  assert.equal(b.model, FROZEN_MODELS.analyst.model);
  assert.equal(b.reasoning.effort, 'high');
  assert.equal(b.max_tokens, 64_000);
  assert.equal(b.messages[0].content, CALIBRATE_SYSTEM_PROMPT);
  assert.ok(CALIBRATE_PROMPT_SHA256.length === 64);
  const user = b.messages[1].content;
  assert.ok(user.includes(policy.overview().active.profile.text.trim()), 'the full profile');
  assert.ok(user.includes(PROMPT_LINE), 'the full prompt');
  assert.match(user, /Tohle je jen PR, viz \[URL\]/);                    // the comment through TextPipeline
  assert.match(user, /AI v Raycastu nově ovládá prohlížeč/);             // the item
  assert.match(user, /AI může otevírat stránky/);                        // its source as the editor got it
  assert.match(user, /Vstupní materiál vydání/);                         // 'missing': the material of the edition
  assert.match(user, /#2 Kickstarter – Nová indie hra/);
  assert.match(user, /\[Co by mě mohlo zajímat\?\] Raycast přidal Browser Use/);
  assert.match(user, /Malé studio z Brna/);                              // the missing source text
  for (const bad of [/https?:\/\//, /\[URL[0-9]+\]/, /utm_source|token=abc/, new RegExp(ME), new RegExp(G1), /news@raycast\.example/]) {
    assert.doesNotMatch(user, bad);
  }
  const call = env.s.db.get<{ kind: string; status: string }>("SELECT kind, status FROM model_calls WHERE kind = 'calibrate'")!;
  assert.deepEqual({ ...call }, { kind: 'calibrate', status: 'ok' });
  assert.equal(env.s.db.get<{ n: number }>("SELECT count(*) AS n FROM budget_ledger WHERE kind = 'calibrate' AND status = 'settled'")!.n, 1);
  assert.ok(env.s.seen.some((e) => e.type === 'policy_changed' && e.data.what === 'analysis'));

  // Lifecycle: all analyzed, nothing more to analyze.
  o = policy.overview();
  assert.equal(o.analyzable, 0);
  await rejects(() => policy.analyze(), 'bad_request');
  const state = (fid: number) => policy.overview().feedback.find((f) => f.id === fid)!;
  assert.deepEqual([state(f1).state, state(f2).state, state(f3).state], ['analyzed', 'analyzed', 'analyzed']);
  assert.equal(state(f3).verdict?.conclusion, 'no_change');
  const [pPrompt, pProfile] = o.proposals;                               // newest first
  assert.equal(pProfile.doc, 'profile');
  assert.equal(pProfile.baseVersion.label, 'profile-V4');
  assert.deepEqual(pProfile.feedbackIds, [f1]);
  assert.deepEqual(state(f1).proposalIds, [pProfile.id]);

  // Confirm "no change" → closed; a wrong confirmation is refused.
  await rejects(() => policy.confirmNoChange(f1), 'bad_request');
  assert.equal(policy.confirmNoChange(f3).state, 'closed');
  // Rejecting the only proposal of f2 closes it; applying the profile proposal closes f1 and creates profile-V5.
  assert.equal(policy.reject(pPrompt.id, 'Nechci').status, 'rejected');
  assert.equal(state(f2).state, 'closed');
  await rejects(() => policy.accept(pPrompt.id), 'conflict');
  policy.accept(pProfile.id);
  const res = policy.apply([pProfile.id]);
  assert.equal(res.applied, true);
  const v = (res as { versions: Array<{ id: number; label: string; origin: string; proposalIds: number[]; feedbackIds: number[]; active: boolean }> }).versions[0];
  assert.deepEqual({ label: v.label, origin: v.origin, proposalIds: v.proposalIds, feedbackIds: v.feedbackIds, active: v.active },
    { label: 'profile-V5', origin: 'approved', proposalIds: [pProfile.id], feedbackIds: [f1], active: true });
  assert.match(policy.version(v.id).text, /Firemní PR o vlastních produktech/);
  assert.equal(state(f1).state, 'closed');
  assert.equal(policy.overview().proposals.find((p) => p.id === pProfile.id)!.appliedVersionId, v.id);

  // Reopen: back to unanalyzed and analyzable; the rejected proposal is shown to the analyst and refused if repeated.
  assert.equal(policy.reopen(f2).state, 'unanalyzed');
  assert.equal(policy.overview().analyzable, 1);
  env.or.push(analysis([[f2, 'prompt']], [prop('prompt', [f2], PROMPT_LINE, `${PROMPT_LINE}  Objevné položky zařaď i tehdy, když téma v profilu chybí.`, 'Znovu')]));
  const again = await analyzed(policy);
  assert.equal(again.status, 'ok');
  assert.deepEqual(again.discarded, [{ title: 'Znovu', reason: 'opakuje dříve zamítnutý návrh' }]);
  const user2 = calBodies(env)[1].messages[1].content;
  assert.match(user2, /Dříve zamítnuté návrhy/);
  assert.match(user2, /Důvod zamítnutí: Nechci/);
  assert.match(user2, /profile-V4 → profile-V5/);                        // the edition's profile differs from the active one
  assert.match(user2, /\+ .*Firemní PR o vlastních produktech/);
});

test('failed analyses: a missing verdict is invalid_output, a spent budget sends nothing; both leave the feedback analyzable', async (t) => {
  const { env, f1, f2, policy } = await setup(t);
  env.or.push(analysis([[f1, 'profile'], [f2, 'prompt']]));                // f3 missing
  let run = await analyzed(policy);
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'invalid_output');
  assert.equal(policy.overview().analyzable, 3);
  assert.deepEqual(policy.overview().proposals, []);

  env.s.db.run("INSERT INTO budget_ledger (day, kind, reserved_micro, actual_micro, status, cost_source, boot_id, created_at) VALUES ('2026-11-26', 'editor', 5000000, 5000000, 'settled', 'billed', 'x', 0)");
  const sent = calBodies(env).length;
  run = await analyzed(policy);
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'budget_exhausted');
  assert.equal(calBodies(env).length, sent);
  assert.equal(policy.overview().analyzable, 3);
});

test('validateAnalysis: structure, verdict coverage, discard reasons', () => {
  const base = { prompt: 'A {{kontext}} B {{profil}} C\nřádek jedna\nřádek jedna\n', profile: 'Profil.\nVěta X.\n' };
  const ctx = { feedbackIds: [1, 2], base, rejected: [{ doc: 'profile' as const, original: 'Věta X.', texts: ['Věta Y.'], feedbackIds: [2] }] };
  assert.equal(validateAnalysis(null, ctx).ok, false);
  assert.equal(validateAnalysis({ summary: 's', feedback: [{ feedback_id: 1, conclusion: 'profile', reason: 'r' }], proposals: [] }, ctx).ok, false);
  assert.equal(validateAnalysis({ summary: 's', feedback: [{ feedback_id: 1, conclusion: 'x', reason: 'r' }, { feedback_id: 2, conclusion: 'both', reason: 'r' }], proposals: [] }, ctx).ok, false);
  assert.equal(validateAnalysis({ summary: 's', feedback: [1, 2, 3].map((f) => ({ feedback_id: f, conclusion: 'both', reason: 'r' })), proposals: [] }, ctx).ok, false);
  const v = validateAnalysis({ summary: 's', feedback: [{ feedback_id: 1, conclusion: 'both', reason: 'r' }, { feedback_id: 2, conclusion: 'profile', reason: 'r' }],
    proposals: [
      prop('prompt', [1], 'řádek jedna', 'x', 'vícekrát'),
      prop('prompt', [1], 'A {{kontext}} B', 'A B', 'značky'),
      prop('profile', [2], 'Věta X.', ' Věta  Y. ', 'zamítnutý'),
      prop('profile', [1], 'Věta X.', 'Věta X.  ', 'beze změny'),
      prop('prompt', [2], 'C\n', 'D\n', 'závěr'),
      prop('profile', [], 'Věta X.', 'Z', 'bez vazby'),
      prop('profile', [1], '', 'Z', 'prázdné'),
      prop('profile', [1, 2], 'Věta X.', 'Věta X.\nVěta Z.', 'vložení'),
      prop('profile', [1], 'Věta X.', 'Věta X.\nVěta Z.', 'duplicita'),
    ] }, ctx);
  assert.ok(v.ok);
  if (!v.ok) return;
  assert.deepEqual(v.proposals.map((p) => p.title), ['vložení']);
  assert.deepEqual(v.discarded.map((d) => d.title), ['vícekrát', 'značky', 'zamítnutý', 'beze změny', 'závěr', 'bez vazby', 'prázdné', 'duplicita']);
  assert.deepEqual(v.verdicts.map((x) => x.feedbackId), [1, 2]);
});

test('decisions and apply: all-or-nothing, not accepted, conflict, placeholders, stale and rebase, edit', async (t) => {
  const { env, f1, f2, f3, policy } = await setup(t);
  const PROFILE_A = 'U financí rozlišuji požadavek na platbu od účetního dokladu k již uskutečněné platbě.';
  env.or.push(analysis([[f1, 'both'], [f2, 'prompt'], [f3, 'prompt']], [
    prop('profile', [f1], PROFILE_LINE, `${PROFILE_LINE} (A)`, 'A'),
    prop('profile', [f1], PROFILE_A, `${PROFILE_A} (B)`, 'B'),
    prop('prompt', [f2], PROMPT_LINE, `${PROMPT_LINE} (C)`, 'C'),
    prop('prompt', [f3], `Nezvyšuj hodnocení položky jen proto, aby bylo vydání obsahově bohatší. ${PROMPT_LINE}\n`, 'Nové znění (D).\n', 'D'),
    prop('prompt', [f2], '## Kontext\n\n{{kontext}}', '## Kontext vydání\n\n{{kontext}}', 'E'),
  ]));
  assert.equal((await analyzed(policy)).status, 'ok');
  const id = (title: string) => policy.overview().proposals.find((p) => p.title === title)!.id;
  const [A, B, C, D, E] = ['A', 'B', 'C', 'D', 'E'].map(id);

  // Not accepted → nothing changes.
  policy.accept(A);
  let r = policy.apply([A, B]);
  assert.deepEqual(r, { applied: false, problems: [{ proposalId: B, reason: 'not_accepted' }] });
  assert.equal(policy.overview().versions.length, 6);
  assert.equal(policy.unaccept(A).status, 'pending');
  assert.equal(policy.accept(A).status, 'accepted');
  assert.equal(policy.accept(A).status, 'accepted');                      // idempotent

  // Overlapping passages of one document conflict (C inside D); the profile part is not applied either (all-or-nothing).
  for (const x of [B, C, D]) policy.accept(x);
  r = policy.apply([A, B, C, D]);
  assert.equal(r.applied, false);
  assert.deepEqual((r as { problems: unknown[] }).problems, [{ proposalId: C, reason: 'conflict', withId: D }, { proposalId: D, reason: 'conflict', withId: C }]);
  assert.equal(policy.overview().active.profile.label, 'profile-V4');

  // Edited wording that drops a placeholder is refused at apply.
  await rejects(() => policy.edit(E, '   '), 'bad_request');
  await rejects(() => policy.edit(E, '## Kontext\n\n{{kontext}}'), 'bad_request');
  assert.equal(policy.edit(E, '## Kontext vydání\n').edited, '## Kontext vydání\n');
  policy.accept(E);
  r = policy.apply([E]);
  assert.deepEqual(r, { applied: false, problems: [{ proposalId: E, reason: 'placeholders' }] });
  policy.reject(E);
  await rejects(() => policy.edit(E, 'x'), 'conflict');

  // Two proposals of one document → one new version with both changes; another document → its own version.
  r = policy.apply([A, B, C]);
  assert.equal(r.applied, true);
  const versions = (r as { versions: Array<{ doc: string; label: string; proposalIds: number[] }> }).versions;
  assert.deepEqual(versions.map((v) => [v.doc, v.label, v.proposalIds]).sort(), [['profile', 'profile-V5', [A, B]], ['prompt', 'editor.system.v6', [C]]]);
  const o = policy.overview();
  assert.match(o.active.profile.text, /před esejemi a spekulacemi\. \(A\)/);
  assert.match(o.active.profile.text, /uskutečněné platbě\. \(B\)/);
  assert.match(o.active.prompt.text, /položek\. \(C\)/);
  assert.ok(o.active.prompt.text.includes('{{kontext}}') && o.active.prompt.text.includes('{{profil}}'));
  assert.ok(env.s.seen.some((e) => e.type === 'policy_changed' && e.data.what === 'version'));

  // D was based on editor.system.v5: stale now; apply refuses; its original no longer exists → rebase conflict.
  const d = o.proposals.find((p) => p.id === D)!;
  assert.equal(d.stale, true);
  assert.deepEqual(policy.apply([D]), { applied: false, problems: [{ proposalId: D, reason: 'stale' }] });
  await rejects(() => policy.rebase(D), 'conflict');
  // An edit that keeps the original passage valid in the new version can be rebased and applied.
  env.s.db.run('UPDATE calibration_proposals SET original = ? WHERE id = ?', 'Nezvyšuj hodnocení položky jen proto, aby bylo vydání obsahově bohatší.', D);
  const rb = policy.rebase(D);
  assert.equal(rb.stale, false);
  assert.equal(rb.baseVersion.label, 'editor.system.v6');
  assert.equal(env.s.db.get<{ r: number }>('SELECT rebased_from AS r FROM calibration_proposals WHERE id = ?', D)!.r,
    o.versions.find((v) => v.label === 'editor.system.v5')!.id);
  r = policy.apply([D]);
  assert.equal(r.applied, true);
  assert.equal(policy.overview().active.prompt.label, 'editor.system.v7');
  await rejects(() => policy.reject(D), 'conflict');
  assert.deepEqual(policy.apply([A]), { applied: false, problems: [{ proposalId: A, reason: 'not_accepted' }] });
  await rejects(() => policy.apply([]), 'bad_request');
  await rejects(() => policy.apply([999]), 'not_found');
});

test('revert: a new version with the text of an older one; the active text or a missing version is refused', async (t) => {
  const env = testEngine(t, { accounts: [ME] });
  const policy = policyOf(env);
  const o = policy.overview();
  const v3 = o.versions.find((v) => v.label === 'profile-V3')!;
  await rejects(() => policy.revert(o.active.profile.id), 'bad_request');
  await rejects(() => policy.revert(999), 'not_found');
  // Prompts v2–v4 predate the editor schema v3 (item terms, HTML link rules): history only, never restored.
  for (const label of ['editor.system.v2', 'editor.system.v3', 'editor.system.v4']) {
    const pv = o.versions.find((v) => v.label === label)!;
    assert.equal(pv.revertable, false);
    await rejects(() => policy.revert(pv.id), 'bad_request');
  }
  assert.equal(o.versions.find((v) => v.label === 'editor.system.v5')!.revertable, false);   // active
  assert.equal(v3.revertable, true);
  const r = policy.revert(v3.id);
  assert.deepEqual({ label: r.label, origin: r.origin, revertOf: r.revertOf, parentId: r.parentId, active: r.active },
    { label: 'profile-V5', origin: 'revert', revertOf: v3.id, parentId: o.active.profile.id, active: true });
  assert.equal(policy.version(r.id).text, policy.version(v3.id).text);
  assert.equal(policy.version(r.id).sha256, v3.sha256);
  await rejects(() => policy.revert(v3.id), 'bad_request');               // equal to the active text now
  // Seeding again does not change the active version.
  assert.equal(seedPolicy(env.s.db, env.clock.now()), 0);
  assert.equal(policy.overview().active.profile.id, r.id);
});

test('restart: a run left running by an earlier process is failed (interrupted); the feedback can be analyzed again', async (t) => {
  const { env, f1, f2, f3, policy } = await setup(t);
  env.or.push({ ...analysis([[f1, 'no_change'], [f2, 'no_change'], [f3, 'no_change']]), hang: true });
  policy.analyze();
  await flush();
  assert.equal(policy.overview().runs[0].status, 'running');
  env.restart();
  const after = policyOf(env);
  t.after(() => after.stop());
  const run = after.overview().runs[0];
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'interrupted');
  assert.equal(after.overview().analyzable, 3);
  env.or.script.length = 0;
  env.or.push(analysis([[f1, 'no_change'], [f2, 'no_change'], [f3, 'no_change']]));
  assert.equal((await analyzed(after)).status, 'ok');
});

test('line diff', () => {
  assert.deepEqual(lineDiff('a\nb\nc', 'a\nx\nc').map((l) => `${l.op}${l.line}`), [' a', '-b', '+x', ' c']);
  assert.equal(diffText('a\nb', 'a\nb'), '');
  assert.equal(diffText('1\n2\n3\n4\n5\n6\n7', '1\n2\n3\n4\n5\n6\nX', 1), '…\n  6\n- 7\n+ X');
});

test('REST: overview, analysis, decisions, apply, revert; guards and validation; SSE payload', async (t) => {
  const { env, f1, f2, f3, policy } = await setup(t);
  const { createApiServer } = await import('../src/api/server.ts');
  const { createBootstrapService } = await import('../src/bootstrap/bootstrap.ts');
  const bootstrap = createBootstrapService({ db: env.s.db, sync: env.s.sync, clock: env.clock, artifacts: env.s.artifacts,
    accounts: () => env.gmail.accounts() });
  const api = createApiServer({ queries: env.s.queries, builds: env.s.builds, feedback: env.s.feedback, saved: env.s.saved, bootstrap,
    diag: env.s.diag, events: env.s.events, oauth: null, webDir: null, statusIntervalMs: 60_000, policy });
  const port = await api.listen(await freePort(), '127.0.0.1');
  t.after(() => api.close());

  const ov = await call(port, 'GET', '/api/policy');
  assert.equal(ov.status, 200);
  assert.equal(ov.json.analyzable, 3);
  assert.equal(ov.json.active.prompt.label, 'editor.system.v5');
  assert.equal((await call(port, 'GET', `/api/policy/versions/${ov.json.active.profile.id}`)).json.text, ov.json.active.profile.text);
  assert.equal((await call(port, 'GET', '/api/policy/versions/999')).status, 404);

  env.or.push(analysis([[f1, 'profile'], [f2, 'no_change'], [f3, 'no_change']], [prop('profile', [f1], PROFILE_LINE, `${PROFILE_LINE} Nové.`)]));
  assert.equal((await call(port, 'POST', '/api/policy/analyze', { body: { x: 1 } })).status, 400);
  const an = await call(port, 'POST', '/api/policy/analyze');
  assert.equal(an.status, 202, an.text);
  assert.ok(Number.isInteger(an.json.runId));
  await policy.whenIdle();
  const pid = (await call(port, 'GET', '/api/policy')).json.proposals[0].id;

  const foreign = await call(port, 'POST', `/api/policy/proposals/${pid}/accept`, { headers: { origin: 'http://evil.test' } });
  assert.equal(foreign.status, 403);
  const plain = await call(port, 'POST', `/api/policy/proposals/${pid}/accept`, { headers: { 'content-type': 'text/plain' } });
  assert.equal(plain.status, 415);
  assert.equal(policy.overview().proposals[0].status, 'pending');

  const ed = await call(port, 'PUT', `/api/policy/proposals/${pid}`, { body: { text: `${PROFILE_LINE} Upraveno.` } });
  assert.equal(ed.status, 200, ed.text);
  assert.equal(ed.json.edited, `${PROFILE_LINE} Upraveno.`);
  assert.equal((await call(port, 'PUT', `/api/policy/proposals/${pid}`, { body: { text: 1 } })).status, 400);
  assert.equal((await call(port, 'POST', `/api/policy/proposals/${pid}/accept`)).json.status, 'accepted');
  assert.equal((await call(port, 'POST', '/api/policy/apply', { body: { proposalIds: 'x' } })).status, 400);
  const ap = await call(port, 'POST', '/api/policy/apply', { body: { proposalIds: [pid] } });
  assert.equal(ap.status, 200);
  assert.equal(ap.json.applied, true);
  assert.equal(ap.json.versions[0].label, 'profile-V5');
  assert.match(policy.overview().active.profile.text, /Upraveno\./);

  assert.equal((await call(port, 'POST', `/api/policy/feedback/${f2}/confirm`)).json.state, 'closed');
  assert.equal((await call(port, 'POST', `/api/policy/feedback/${f3}/reopen`)).json.state, 'unanalyzed');
  assert.equal((await call(port, 'POST', `/api/policy/feedback/${f1}/confirm`)).status, 400);
  const v4 = policy.overview().versions.find((v) => v.label === 'profile-V4')!;
  const rv = await call(port, 'POST', `/api/policy/versions/${v4.id}/revert`);
  assert.equal(rv.status, 200, rv.text);
  assert.equal(rv.json.origin, 'revert');
  assert.equal((await call(port, 'POST', '/api/policy/proposals/999/reject', { body: { reason: 'x' } })).status, 404);

  assert.deepEqual(ssePayload({ type: 'policy_changed', data: { what: 'version' } }), { what: 'version' });
  assert.equal(ssePayload({ type: 'policy_changed', data: { what: 'x' as 'version' } }), null);
});
