// Frozen prompt files and copied code: hashes match PROVENANCE.json, byte copies match the experiment sources
// (when the local-only spike/ directory exists), the pipeline refuses to start on a modified file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../src/artifacts.ts';
import { createTextPipeline, DEFAULT_FROZEN_DIR, FROZEN_FILES, loadFrozen, type Provenance } from '../src/text/pipeline.ts';
import { PROFILE_SEED } from '../src/policy/store.ts';
import { tempDir } from './fakes/tmp.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REAL_FROZEN_DIR = join(ROOT, 'engine', 'frozen');
const prov = JSON.parse(readFileSync(join(DEFAULT_FROZEN_DIR, 'PROVENANCE.json'), 'utf8')) as Provenance;
const hasSpike = existsSync(join(ROOT, 'spike', 't22')) && existsSync(join(ROOT, 'spike', 't20'));
const fileSha = (p: string) => sha256(readFileSync(p));

test('every frozen file is listed in PROVENANCE.json with its current SHA-256', () => {
  // Active files plus the superseded versions kept for the editions built with them (prompts v2–v4, schema v2, profile V3).
  const listed = Object.keys(prov.files).sort();
  const active: string[] = Object.values(FROZEN_FILES);
  for (const f of active) assert.ok(listed.includes(f), f);
  assert.deepEqual(listed.filter((f) => !active.includes(f)), ['editor.schema.v2.json', 'editor.system.v2.md', 'editor.system.v3.md', 'editor.system.v4.md', 'profile-V3.md']);
  for (const [f, e] of Object.entries(prov.files)) assert.equal(fileSha(join(DEFAULT_FROZEN_DIR, f)), e.sha256, f);
  assert.deepEqual(readdirSync(DEFAULT_FROZEN_DIR).filter((f) => !f.startsWith('.')).sort(), [...listed, 'PROVENANCE.json'].sort());
});

test('byte copies: profile V3 is a byte copy, segmenter C prompt and schema have the frozen T22 hashes', () => {
  assert.equal(prov.files['profile-V3.md'].copy, 'byte');
  assert.equal(prov.files['profile-V3.md'].sourceSha256, prov.files['profile-V3.md'].sha256);
  const expected: Record<string, string> = {
    'segment-C.system.md': 'd1aebe62ca910709cbd4fcf951a9f5b5c779cc6f95deae39d15544f63d18e0b9',
    'segment-C.schema.json': 'ea3f37c5b0e675b1735529fe32fa5dd86f552166b84ddf0a951354701a744998',
  };
  for (const [f, h] of Object.entries(expected)) {
    assert.equal(prov.files[f].copy, 'byte', f);
    assert.equal(prov.files[f].sha256, h, f);
    assert.equal(prov.files[f].sourceSha256, h, f);
  }
  assert.equal(prov.files['editor.system.v2.md'].sourceSha256, '2f6b1f4eeff8172c3ac4056d32a48e0289c348b13449374260153dd869cb8f2e');
  assert.equal(prov.files['editor.schema.v2.json'].sourceSha256, '8a1c61f546faccc1d1e9f9333172f9fe648640306ad55a0b9e93990a46a4a34a');
});

test('experiment sources still have the recorded hashes (local only)', { skip: !hasSpike && 'spike/ není k dispozici' }, () => {
  for (const [f, e] of Object.entries(prov.files)) assert.equal(fileSha(join(ROOT, e.source)), e.sourceSha256, `${f} ← ${e.source}`);
  // Provenance headers of the copied code name existing sources with their current hash.
  const textDir = join(ROOT, 'engine', 'src', 'text');
  for (const f of ['t22/frame.ts', 't22/blocks.ts', 't22/cuts.ts', 'secrets.ts', 'prepare.ts', 'render.ts']) {
    const src = readFileSync(join(textDir, f), 'utf8');
    const refs = [...src.matchAll(/(spike\/[\w./-]+\.mjs) sha256 ([0-9a-f]{64})/g)];
    assert.ok(refs.length > 0, f);
    for (const [, p, h] of refs) assert.equal(fileSha(join(ROOT, p)), h, `${f}: ${p}`);
  }
});

test('editor schema v3: fixed section keys, the T20 item + terms, stricter reference patterns', () => {
  const fz = loadFrozen();
  const s = fz.editorSchema as any;
  assert.deepEqual(s.required, ['rubriky']);
  assert.equal(s.additionalProperties, false);
  const r = s.properties.rubriky;
  assert.deepEqual(r.required, ['stalo_se', 'potrebuje', 'zajimave', 'dalsi']);
  assert.deepEqual(Object.keys(r.properties), ['stalo_se', 'potrebuje', 'zajimave', 'dalsi']);
  assert.equal(r.additionalProperties, false);
  const t20 = JSON.parse(readFileSync(join(DEFAULT_FROZEN_DIR, 'editor.schema.v2.json'), 'utf8')).properties.rubriky.properties.stalo_se.items;
  // v3 = v2 + terms (V0.2 "Vysvětli"): required in the strict schema, an array of strings that may be empty.
  for (const k of ['stalo_se', 'potrebuje', 'zajimave', 'dalsi']) {
    const { terms, ...rest } = r.properties[k].items.properties;
    assert.deepEqual(terms, { type: 'array', items: { type: 'string' } });
    assert.deepEqual({ ...r.properties[k].items, properties: rest, required: r.properties[k].items.required.filter((x: string) => x !== 'terms') }, t20);
    assert.deepEqual(r.properties[k].items.required, ['title', 'summary', 'detail', 'sources', 'links', 'terms']);
  }
  assert.equal(prov.files['editor.schema.v3.json'].sourceSha256, prov.files['editor.schema.v2.json'].sha256);
  assert.deepEqual(t20.required, ['title', 'summary', 'detail', 'sources', 'links']);
  assert.equal(t20.properties.sources.minItems, 1);
  const src = new RegExp(t20.properties.sources.items.pattern), ref = new RegExp(t20.properties.links.items.properties.ref.pattern);
  for (const ok of ['#1', '#12', '#3.4']) assert.ok(src.test(ok), ok);
  for (const bad of ['#0', '#01', '#1.0', '#1.', '1', '#1.2.3']) assert.ok(!src.test(bad), bad);
  assert.ok(ref.test('[URL17]'));
  for (const bad of ['[URL0]', '[URL]', 'URL1', '[URL1] ']) assert.ok(!ref.test(bad), bad);
  assert.equal(JSON.stringify(s).includes('$ref'), false);
});

test('editor template: placeholders once, T20 paragraphs 1–4 verbatim', { skip: !hasSpike && 'spike/ není k dispozici' }, () => {
  const fz = loadFrozen();
  for (const ph of ['{{kontext}}', '{{profil}}']) assert.equal(fz.editorTemplate.split(ph).length, 2, ph);
  const t20 = readFileSync(join(ROOT, 'spike', 't18', 'prompts', 'editor.system.md'), 'utf8');
  const head = t20.slice(0, t20.indexOf('\n\n## Kontext'));
  assert.ok(fz.editorTemplate.startsWith(`${head}\n\n## Rubriky\n`));
});

test('the pipeline refuses to start when a frozen file differs from PROVENANCE.json', (t) => {
  const dir = tempDir(t);
  for (const f of [...Object.values(FROZEN_FILES), 'PROVENANCE.json']) copyFileSync(join(DEFAULT_FROZEN_DIR, f), join(dir, f));
  assert.doesNotThrow(() => createTextPipeline(dir));
  writeFileSync(join(dir, 'profile-V4.md'), `${readFileSync(join(dir, 'profile-V4.md'), 'utf8')}\n`);
  assert.throws(() => createTextPipeline(dir), /profile-V4\.md does not match PROVENANCE\.json/);
});

test('versions expose the frozen hashes', () => {
  const tp = createTextPipeline();
  assert.equal(tp.versions.promptSha256, prov.files['editor.system.v5.md'].sha256);
  assert.equal(tp.versions.schemaSha256, prov.files['editor.schema.v3.json'].sha256);
  assert.equal(tp.versions.profileSha256, prov.files['profile-V4.md'].sha256);
  assert.equal(tp.versions.blocker, 1);
  assert.equal(tp.versions.format, 2);
  assert.match(tp.versions.segConfigSha256, /^[0-9a-f]{64}$/);
});

// Korekce po vydání č. 1: prompt v3 and profile V4 are derived from v2/V3 by additions; every line of the previous version
// survives in order except the lines the correction replaces explicitly.
function keptLines(prev: string, next: string, replaced: string[]): void {
  const lines = next.split('\n');
  let i = 0;
  for (const l of prev.split('\n')) {
    if (replaced.includes(l)) continue;
    while (i < lines.length && lines[i] !== l) i++;
    assert.ok(i < lines.length, `line lost: ${l.slice(0, 60)}`);
    i++;
  }
}

test('prompt v3 = v2 + the stalo_se rule and the Hodnocení section', () => {
  const v2 = readFileSync(join(DEFAULT_FROZEN_DIR, 'editor.system.v2.md'), 'utf8');
  const v3 = readFileSync(join(DEFAULT_FROZEN_DIR, 'editor.system.v3.md'), 'utf8');
  assert.equal(prov.files['editor.system.v3.md'].sourceSha256, prov.files['editor.system.v2.md'].sha256);
  keptLines(v2, v3, []);
  for (const ph of ['{{kontext}}', '{{profil}}']) assert.equal(v3.split(ph).length, 2, ph);
  assert.match(v3, /\n## Hodnocení\n/);
  assert.match(v3, /Žádná rubrika nemá minimální počet položek\./);
  assert.match(v3, /Počet publikovaných sdělení z jednoho zdroje není omezen\./);
  assert.match(v3, /Oborové zajímavosti patří do rubriky „Co by mě mohlo zajímat\?“/);
});

test('example profile V4 = example V3 + additions (zásilky, finance, konkrétní výsledky)', () => {
  // The tests run over the invented *.example profiles (test/frozenExample.ts); the reader's own profile is local only.
  const v3 = readFileSync(join(DEFAULT_FROZEN_DIR, 'profile-V3.md'), 'utf8');
  const v4 = readFileSync(join(DEFAULT_FROZEN_DIR, 'profile-V4.md'), 'utf8');
  assert.equal(prov.files['profile-V4.md'].sourceSha256, prov.files['profile-V3.md'].sha256);
  const replaced = v3.split('\n').filter((l) => /^# Uživatelský profil V3$|faktura k úhradě\.$/.test(l));
  assert.equal(replaced.length, 2);
  keptLines(v3, v4, replaced);
  assert.ok(v3.startsWith('# Uživatelský profil V3\n'));
  assert.ok(v4.startsWith('# Uživatelský profil V4\n'));
  for (const re of [/Potvrzení již uskutečněného doručení je zpravidla šum\./, /požadavek na platbu od účetního dokladu/,
    /Preferuji konkrétní výsledky/]) assert.match(v4, re);
});

// The reader's local files (profile-V*.md, PROVENANCE.json; .gitignore): when present they match their PROVENANCE.json,
// which agrees with PROVENANCE.json.example in everything but the profile entries.
const hasLocal = ['PROVENANCE.json', ...PROFILE_SEED].every((f) => existsSync(join(REAL_FROZEN_DIR, f)));
test('local profile and PROVENANCE.json agree with the tracked files (local only)', { skip: !hasLocal && 'lokální profil není k dispozici' }, () => {
  const local = JSON.parse(readFileSync(join(REAL_FROZEN_DIR, 'PROVENANCE.json'), 'utf8')) as Provenance;
  const example = JSON.parse(readFileSync(join(REAL_FROZEN_DIR, 'PROVENANCE.json.example'), 'utf8')) as Provenance;
  const profiles: string[] = [...PROFILE_SEED];
  const strip = (p: Provenance) => Object.fromEntries(Object.entries(p.files).filter(([f]) => !profiles.includes(f)));
  assert.deepEqual(strip(local), strip(example));
  assert.deepEqual(Object.keys(local.files).sort(), Object.keys(example.files).sort());
  for (const [f, e] of Object.entries(local.files)) assert.equal(fileSha(join(REAL_FROZEN_DIR, f)), e.sha256, f);
  assert.doesNotThrow(() => createTextPipeline(REAL_FROZEN_DIR));
});

test('prompt v5 = v4 + the section Pojmy k vysvětlení and terms in the output description', () => {
  const v4 = readFileSync(join(DEFAULT_FROZEN_DIR, 'editor.system.v4.md'), 'utf8');
  const v5 = readFileSync(join(DEFAULT_FROZEN_DIR, 'editor.system.v5.md'), 'utf8');
  assert.equal(prov.files['editor.system.v5.md'].sourceSha256, prov.files['editor.system.v4.md'].sha256);
  const replaced = v4.split('\n').filter((l) => l.startsWith('Výstupem je jeden JSON objekt podle schématu'));
  assert.equal(replaced.length, 1);
  keptLines(v4, v5, replaced);
  for (const ph of ['{{kontext}}', '{{profil}}']) assert.equal(v5.split(ph).length, 2, ph);
  assert.match(v5, /\n## Pojmy k vysvětlení\n/);
  assert.match(v5, /nejvýše pět pojmů/);
  assert.match(v5, /Prázdný seznam je běžný a správný výsledek\./);
  assert.match(v5, /pojmy k vysvětlení \(`terms`/);
});
