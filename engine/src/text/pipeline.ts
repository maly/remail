import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, sha256 } from '../artifacts.ts';
import { FROZEN_MODELS, OPENROUTER_PROVIDER } from '../config.ts';
import type { CutsCheck, EditorInput, EditorInputArgs, PreparedMessage, RawMessage, SegmenterInput, TextPipeline } from '../types.ts';
import { extractAuthSecrets, isAuthSubject } from './auth.ts';
import { PREP_VERSION, jevText, prepareMessage } from './prepare.ts';
import { buildEditorInput, checkCuts, segmenterUser } from './render.ts';
import { BLOCKER_VERSION } from './t22/blocks.ts';

// Composition of the text pipeline (WP3) over the frozen prompt files. Pure apart from reading engine/frozen once;
// every frozen file is checked against PROVENANCE.json, a mismatch refuses to start.

// The reader's profiles (profile-V*.md) and PROVENANCE.json are local only (.gitignore, like .env); the repository
// carries invented *.example copies. ENGINE_FROZEN_DIR points elsewhere (the tests use a copy built from the examples).
export const DEFAULT_FROZEN_DIR = process.env.ENGINE_FROZEN_DIR || fileURLToPath(new URL('../../frozen/', import.meta.url));

// Reads a frozen file; a missing local-only file with an example next to it names the copy step.
export function readFrozenFile(dir: string, file: string): Buffer {
  const path = join(dir, file);
  if (!existsSync(path) && existsSync(`${path}.example`)) {
    throw new Error(`frozen file ${file} is missing: copy ${file}.example to ${file} (see README)`);
  }
  return readFileSync(path);
}
export const SEGMENTER_INPUT_FORMAT = 'seg-c-frame-v1';

export const FROZEN_FILES = {
  editorPrompt: 'editor.system.v5.md',
  editorSchema: 'editor.schema.v3.json',
  profile: 'profile-V4.md',
  segmentPrompt: 'segment-C.system.md',
  segmentSchema: 'segment-C.schema.json',
} as const;

export interface ProvenanceEntry { sha256: string; source: string; sourceSha256: string; copy: 'byte' | 'derived'; reason: string }
export interface Provenance { version: 1; files: Record<string, ProvenanceEntry> }

export interface Frozen {
  dir: string;
  editorTemplate: string;
  editorSchema: Record<string, unknown>;
  profile: string;
  segmentPrompt: string;
  segmentSchema: Record<string, unknown>;
  sha256: Record<keyof typeof FROZEN_FILES, string>;
}

export function loadFrozen(dir: string = DEFAULT_FROZEN_DIR): Frozen {
  const prov = JSON.parse(readFrozenFile(dir, 'PROVENANCE.json').toString('utf8')) as Provenance;
  const text: Record<string, string> = {};
  const hash: Record<string, string> = {};
  for (const [key, file] of Object.entries(FROZEN_FILES)) {
    const bytes = readFrozenFile(dir, file);
    const h = sha256(bytes);
    const expected = prov.files?.[file]?.sha256;
    if (!expected || expected !== h) throw new Error(`frozen file ${file} does not match PROVENANCE.json`);
    text[key] = bytes.toString('utf8');
    hash[key] = h;
  }
  return {
    dir,
    editorTemplate: text.editorPrompt,
    editorSchema: JSON.parse(text.editorSchema) as Record<string, unknown>,
    profile: text.profile,
    segmentPrompt: text.segmentPrompt,
    segmentSchema: JSON.parse(text.segmentSchema) as Record<string, unknown>,
    sha256: hash as Frozen['sha256'],
  };
}

// Segmentation cache key part that does not depend on the message (architecture §8.2).
export function segmenterConfig(fz: Frozen): Record<string, unknown> {
  const m = FROZEN_MODELS.segmenter;
  return {
    model: m.model, reasoning: { effort: m.reasoningEffort }, max_tokens: m.maxTokens, provider: OPENROUTER_PROVIDER,
    promptSha256: fz.sha256.segmentPrompt, schemaSha256: fz.sha256.segmentSchema,
    blockerVersion: BLOCKER_VERSION, prepVersion: PREP_VERSION, format: SEGMENTER_INPUT_FORMAT, cuts: 'strict',
  };
}

export type FullTextPipeline = TextPipeline & { readonly frozen: Frozen };

export function createTextPipeline(frozenDir: string = DEFAULT_FROZEN_DIR): FullTextPipeline {
  const frozen = loadFrozen(frozenDir);
  const segConfigSha256 = sha256(canonicalJson(segmenterConfig(frozen)));
  const versions = Object.freeze({
    prep: PREP_VERSION, format: 2 as const, blocker: BLOCKER_VERSION, promptSha256: frozen.sha256.editorPrompt,
    schemaSha256: frozen.sha256.editorSchema, profileSha256: frozen.sha256.profile, segConfigSha256,
  });
  return Object.freeze({
    frozen,
    versions,
    prepare: (raw: RawMessage, o: { isAuth: boolean }): PreparedMessage => prepareMessage(raw, o),
    jevText: (raw: RawMessage) => jevText(raw),
    segmenterInput(p: PreparedMessage): SegmenterInput {
      const { user, blocks } = segmenterUser(p);
      return { system: frozen.segmentPrompt, user, inputSha256: sha256(user), configSha256: segConfigSha256, blocks };
    },
    checkCuts: (p: PreparedMessage, output: unknown): CutsCheck => checkCuts(p, output),
    // V0.2 "Kalibrace redakce": a build passes the prompt and profile versions it pinned at its start (policy_versions);
    // without them the frozen files apply. The manifest records the SHA-256 of the texts actually used.
    editorInput: (a: EditorInputArgs): EditorInput => buildEditorInput(a, {
      template: a.policy?.prompt ?? frozen.editorTemplate, profile: a.policy?.profile ?? frozen.profile,
      promptSha256: a.policy?.promptSha256 ?? versions.promptSha256, schemaSha256: versions.schemaSha256,
      profileSha256: a.policy?.profileSha256 ?? versions.profileSha256, segConfigSha256, prepVersion: PREP_VERSION,
    }),
    extractAuthSecrets: (raw: RawMessage) => extractAuthSecrets(raw),
    isAuthSubject: (subject: string) => isAuthSubject(subject),
  });
}
