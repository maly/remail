import { sha256 } from '../artifacts.ts';
import { IntegrityError, type BuildRow } from '../edition/freeze.ts';
import { readBuildManifest } from '../edition/queries.ts';
import type { ReadableArtifacts } from '../edition/publish.ts';
import { PLACEHOLDERS } from '../text/render.ts';
import { DEFAULT_FROZEN_DIR, readFrozenFile, type Provenance } from '../text/pipeline.ts';
import type { Db, EditorPolicy, Ms, PolicyDoc, PolicyOrigin, PolicyVersionRef } from '../types.ts';

// Versions of the editorial policy (V0.2 "Kalibrace redakce", návrh §1–§3): the editor prompt template (doc 'prompt')
// and the user profile (doc 'profile'). Every version is an immutable row of policy_versions (triggers refuse UPDATE and
// DELETE) with its full text and SHA-256; the active version of a document is its newest row.
//
// - seed(): the frozen files of engine/frozen in their historical order become the first versions (origin 'frozen').
//   The files themselves never change (PROVENANCE.json); new versions exist only in the DB and are created only by the
//   policy service on the reader's explicit approval (apply) or return to an older text (revert).
// - A build pins the active versions in the transaction that creates its row (pinActive) and its freeze uses exactly
//   those (pinnedPolicy, SHA-256 verified: a mismatch is an integrity error of the build).
// - Editions built before schema v9 are matched to a version by the SHA-256 recorded in their input.json manifest.

export const PROMPT_SEED = ['editor.system.v2.md', 'editor.system.v3.md', 'editor.system.v4.md', 'editor.system.v5.md'] as const;
// Prompts written for older editor schemas (no item terms, no HTML link rules): kept as history, never restored by revert().
export const REVERT_BLOCKED = new Set<string>(['editor.system.v2.md', 'editor.system.v3.md', 'editor.system.v4.md']);
export const PROFILE_SEED = ['profile-V3.md', 'profile-V4.md'] as const;

export interface VersionRow { id: number; doc: PolicyDoc; label: string; text: string; sha256: string; parent_id: number | null;
  origin: PolicyOrigin; frozen_file: string | null; revert_of: number | null; created_at: number }

export const textSha = (text: string): string => sha256(Buffer.from(text, 'utf8'));
export const refOf = (r: Pick<VersionRow, 'id' | 'doc' | 'label'>): PolicyVersionRef => ({ id: r.id, doc: r.doc, label: r.label });

const count = (text: string, needle: string): number => text.split(needle).length - 1;

// Placeholders of the prompt template are technical: the prompt needs each exactly once, the profile none at all.
export function placeholdersOk(doc: PolicyDoc, text: string): boolean {
  return PLACEHOLDERS.every((p) => count(text, p) === (doc === 'prompt' ? 1 : 0));
}

export function placeholderCounts(text: string): string {
  return PLACEHOLDERS.map((p) => count(text, p)).join(',');
}

// Seeds the frozen versions once per file (idempotent by frozen_file). A file not seeded yet is skipped when its document
// already has an approved or reverted version (that one must stay active) or when its label is taken.
export function seedPolicy(db: Db, now: Ms, dir: string = DEFAULT_FROZEN_DIR): number {
  const prov = JSON.parse(readFrozenFile(dir, 'PROVENANCE.json').toString('utf8')) as Provenance;
  const files: Array<[PolicyDoc, string]> = [...PROMPT_SEED.map((f) => ['prompt', f] as [PolicyDoc, string]),
    ...PROFILE_SEED.map((f) => ['profile', f] as [PolicyDoc, string])];
  const texts = files.map(([doc, file]) => {
    const bytes = readFrozenFile(dir, file);
    const h = sha256(bytes);
    if (prov.files?.[file]?.sha256 !== h) throw new Error(`frozen file ${file} does not match PROVENANCE.json`);
    const text = bytes.toString('utf8');
    if (textSha(text) !== h) throw new Error(`frozen file ${file} is not valid UTF-8`);
    if (!placeholdersOk(doc, text)) throw new Error(`frozen file ${file}: unexpected placeholders`);
    return { doc, file, text, sha: h };
  });
  return db.tx(() => {
    let n = 0;
    for (const t of texts) {
      if (db.get('SELECT 1 AS x FROM policy_versions WHERE frozen_file = ?', t.file)) continue;
      if (db.get("SELECT 1 AS x FROM policy_versions WHERE doc = ? AND origin <> 'frozen'", t.doc)) continue;
      const label = t.file.replace(/\.md$/, '');
      if (db.get('SELECT 1 AS x FROM policy_versions WHERE label = ?', label)) continue;
      const parent = db.get<{ id: number }>('SELECT max(id) AS id FROM policy_versions WHERE doc = ?', t.doc)?.id ?? null;
      db.run(`INSERT INTO policy_versions (doc, label, text, sha256, parent_id, origin, frozen_file, created_at)
              VALUES (?, ?, ?, ?, ?, 'frozen', ?, ?)`, t.doc, label, t.text, t.sha, parent, t.file, now);
      n++;
    }
    return n;
  });
}

export const versionRow = (db: Db, id: number): VersionRow | undefined =>
  db.get<VersionRow>('SELECT * FROM policy_versions WHERE id = ?', id);

export const activeRow = (db: Db, doc: PolicyDoc): VersionRow | undefined =>
  db.get<VersionRow>('SELECT * FROM policy_versions WHERE doc = ? ORDER BY id DESC LIMIT 1', doc);

// The text of a version, its SHA-256 verified. A mismatch is an integrity error (never silently used).
export function verifiedText(r: VersionRow): string {
  if (textSha(r.text) !== r.sha256) throw new IntegrityError(`policy version ${r.label}: SHA-256 mismatch`);
  return r.text;
}

// Next label of a new version: editor.system.v<N+1> / profile-V<N+1> (N = the highest existing number of the document).
export function nextLabel(db: Db, doc: PolicyDoc): string {
  const re = doc === 'prompt' ? /^editor\.system\.v([0-9]+)$/ : /^profile-V([0-9]+)$/;
  let max = 0;
  for (const r of db.all<{ label: string }>('SELECT label FROM policy_versions WHERE doc = ?', doc)) {
    const m = re.exec(r.label);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return doc === 'prompt' ? `editor.system.v${max + 1}` : `profile-V${max + 1}`;
}

export function insertVersion(db: Db, v: { doc: PolicyDoc; text: string; origin: 'approved' | 'revert'; revertOf?: number;
  now: Ms }): VersionRow {
  const parent = activeRow(db, v.doc)?.id ?? null;
  const id = db.run(`INSERT INTO policy_versions (doc, label, text, sha256, parent_id, origin, revert_of, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    v.doc, nextLabel(db, v.doc), v.text, textSha(v.text), parent, v.origin, v.revertOf ?? null, v.now).lastInsertRowid;
  return versionRow(db, id)!;
}

// Inside the transaction that creates the build row: the build keeps the versions active at its start.
export function pinActive(db: Db, buildId: number): void {
  db.run(`UPDATE builds SET
            prompt_version_id = (SELECT max(id) FROM policy_versions WHERE doc = 'prompt'),
            profile_version_id = (SELECT max(id) FROM policy_versions WHERE doc = 'profile')
          WHERE id = ?`, buildId);
}

function policyOf(prompt: VersionRow | undefined, profile: VersionRow | undefined): EditorPolicy | undefined {
  if (!prompt || !profile) return undefined;
  const p = verifiedText(prompt);
  if (!placeholdersOk('prompt', p)) throw new IntegrityError(`policy version ${prompt.label}: placeholders`);
  return { prompt: p, promptSha256: prompt.sha256, profile: verifiedText(profile), profileSha256: profile.sha256 };
}

// The policy a build pinned; undefined (no versions pinned: a build of the unit tests without a seed) → frozen files.
export function pinnedPolicy(db: Db, b: Pick<BuildRow, 'prompt_version_id' | 'profile_version_id'>): EditorPolicy | undefined {
  if (b.prompt_version_id == null || b.profile_version_id == null) return undefined;
  const prompt = versionRow(db, b.prompt_version_id);
  const profile = versionRow(db, b.profile_version_id);
  if (!prompt || !profile) throw new IntegrityError('pinned policy version not found');
  return policyOf(prompt, profile);
}

// Today's policy (diagnostic rebuild: today's configuration over an old snapshot).
export function activePolicy(db: Db): EditorPolicy | undefined {
  return policyOf(activeRow(db, 'prompt'), activeRow(db, 'profile'));
}

// The versions an edition was built with: the pinned ids, otherwise (editions before schema v9) the SHA-256 recorded
// in its input.json manifest. null = unknown (no manifest, or a text that is not a known version).
export function buildVersions(db: Db, artifacts: ReadableArtifacts, b: BuildRow): { prompt: PolicyVersionRef | null; profile: PolicyVersionRef | null } {
  const byId = (id: number | null | undefined) => {
    const r = id == null ? undefined : db.get<VersionRow>('SELECT id, doc, label FROM policy_versions WHERE id = ?', id);
    return r ? refOf(r) : null;
  };
  let prompt = byId(b.prompt_version_id);
  let profile = byId(b.profile_version_id);
  if ((!prompt || !profile) && b.input_sha256) {
    try {
      const m = readBuildManifest(artifacts, b);
      const bySha = (doc: PolicyDoc, sha: string) => {
        const r = db.get<VersionRow>('SELECT id, doc, label FROM policy_versions WHERE doc = ? AND sha256 = ? ORDER BY id LIMIT 1', doc, sha);
        return r ? refOf(r) : null;
      };
      prompt ??= bySha('prompt', m.promptSha256);
      profile ??= bySha('profile', m.profileSha256);
    } catch {
      // artifact missing (retention) or unreadable: the version stays unknown
    }
  }
  return { prompt, profile };
}
