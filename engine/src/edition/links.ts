import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EngineError } from '../errors.ts';
import { extractMessageLinks, linkId, LINK_EXTRACTION_VERSION, type ExtractedLink } from '../text/links.ts';
import type { Clock, Db, GmailPort, InputManifest, LinkResolveDto, LinkResolver, Ms, ViewItem } from '../types.ts';
import { gmailUrl, resolvable, safeHref } from './assemble.ts';
import { getBuild, type BuildRow } from './freeze.ts';
import type { ReadableArtifacts } from './publish.ts';
import { readBuildManifest, readBuildView } from './queries.ts';

// Links of the HTML part (korekce extrakce odkazů, .devdoc/ReMail_Engine_0.1_korekce_odkazy.md §6):
//  - at build time the originals of the snapshot are read from Gmail (GET, bounded in time, concurrently with the
//    preprocessing) and their links extracted into a temporary in-memory map; artifacts get only the HMAC of a target,
//    the sanitized context and the source message;
//  - on an explicit request of the reader the original is read again, the links extracted and the target with the
//    matching HMAC is returned (never stored, never logged). Otherwise a fallback to Gmail.
// A failure to read links never blocks an edition: the degradation is recorded in the build timings.

// ── local HMAC key (<ENGINE_DATA_DIR>/link-hmac.key, 0600, created once) ──

export const LINK_KEY_FILE = 'link-hmac.key';

export function loadLinkKey(dataDir: string): Buffer {
  const path = join(dataDir, LINK_KEY_FILE);
  try {
    const key = readFileSync(path);
    if (key.length >= 32) return key;
    throw new Error(`${LINK_KEY_FILE} is shorter than 32 bytes`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;   // created concurrently: read the winner
  }
  return readFileSync(path);
}

// ── build: fetch of the originals ──

export interface LinkFetchRow { seq: number; account: string; gmailId: string; contentStatus: string }
export interface LinkFetchReport { version: number; messages: number; fetched: number; withHtml: number; links: number;
  notFound: number; failed: number; timedOut: number; partial: number; skipped: number; ms: number }
export interface LinkFetchResult { bySeq: Map<number, ExtractedLink[]>; report: LinkFetchReport }
export interface LinkFetcher {
  fetch(rows: LinkFetchRow[], o: { deadlineAt: Ms; signal?: AbortSignal }): Promise<LinkFetchResult>;
}

export const LINK_FETCH_CONCURRENCY = 6;

// onFull: every original read (also one that arrives after the deadline), e.g. to record its unsubscribe link (V0.2).
export function createLinkFetcher(d: { gmail: Pick<GmailPort, 'getFull'>; clock: Clock; onError?(e: unknown): void;
  onFull?(row: LinkFetchRow, full: unknown): void }): LinkFetcher {
  return {
    fetch(rows, o) {
      const t0 = d.clock.now();
      const bySeq = new Map<number, ExtractedLink[]>();
      const report: LinkFetchReport = { version: LINK_EXTRACTION_VERSION, messages: rows.length, fetched: 0, withHtml: 0, links: 0,
        notFound: 0, failed: 0, timedOut: 0, partial: 0, skipped: 0, ms: 0 };
      const todo = rows.filter((r) => r.contentStatus === 'ok');
      report.skipped = rows.length - todo.length;
      let done = false;
      let next = 0;
      const one = async (r: LinkFetchRow) => {
        let full: unknown;
        try {
          full = await d.gmail.getFull(r.account, r.gmailId);
        } catch (e) {
          if (!done) report.failed++;
          d.onError?.(e);
          return;
        }
        if (full !== null) {
          try { d.onFull?.(r, full); } catch (e) { d.onError?.(e); }
        }
        if (done) return;                                  // too late: the build froze without it
        if (full === null) { report.notFound++; return; }
        try {
          const x = extractMessageLinks(full);
          report.fetched++;
          if (x.htmlParts) report.withHtml++;
          if (x.partial) report.partial++;
          report.links += x.links.length;
          bySeq.set(r.seq, x.links);
        } catch {
          report.failed++;                                 // malformed MIME: no links of this message
        }
      };
      const worker = async () => {
        while (!done && next < todo.length && !o.signal?.aborted) await one(todo[next++]);
      };
      return new Promise<LinkFetchResult>((resolve) => {
        const finish = () => {
          if (done) return;
          done = true;
          d.clock.clearTimeout(timer);
          o.signal?.removeEventListener('abort', finish);
          report.timedOut = todo.length - report.fetched - report.notFound - report.failed;
          report.ms = d.clock.now() - t0;
          resolve({ bySeq: new Map(bySeq), report: { ...report } });
        };
        const timer = d.clock.setTimeout(finish, Math.max(0, o.deadlineAt - d.clock.now()));
        o.signal?.addEventListener('abort', finish, { once: true });
        Promise.allSettled(Array.from({ length: Math.min(LINK_FETCH_CONCURRENCY, todo.length) }, worker)).then(finish);
      });
    },
  };
}

// ── reader: verified opening of a link ──

export interface LinkResolverDeps {
  db: Db;
  clock: Clock;
  artifacts: ReadableArtifacts;
  gmail: Pick<GmailPort, 'getFull'>;
  key: Buffer;
  config: { editionTtlH: number };
}

const REF = /^\[?(URL[1-9][0-9]{0,6})\]?$/;
const ITEM = /^(stalo_se|potrebuje|zajimave|dalsi)\.(0|[1-9][0-9]{0,3})$/;

// Does the item show this link (item links or a link in its texts)?
function itemShows(item: ViewItem, key: string): boolean {
  if (item.links.some((l) => l.ref === `[${key}]`)) return true;
  return [item.title, item.summary, item.detail].some((segs) => segs.some((s) => s.t === 'link' && s.ref === key));
}

export function createLinkResolver(d: LinkResolverDeps): LinkResolver {
  const { db, clock, artifacts } = d;

  // The edition is visible (EDITION_TTL_H), or the link belongs to an item the reader saved ("Uloženo na později").
  function access(editionId: number, key: string, itemId?: string): { b: BuildRow; manifest: InputManifest } {
    const b = Number.isInteger(editionId) && editionId > 0 ? getBuild(db, editionId) : undefined;
    if (!b || b.status !== 'published' || b.published_at === null || !b.view_sha256 || !b.input_sha256) {
      throw new EngineError('not_found', 'edition not found');
    }
    if (b.published_at <= clock.now() - d.config.editionTtlH * 3_600_000) {
      if (typeof itemId !== 'string' || !ITEM.test(itemId)) throw new EngineError('expired', 'edition expired');
      const saved = db.get<{ view_sha256: string }>('SELECT view_sha256 FROM saved_items WHERE build_id = ? AND item_id = ?', editionId, itemId);
      if (!saved) throw new EngineError('expired', 'edition expired');
      const item = readBuildView(artifacts, { ...b, view_sha256: saved.view_sha256 }).sections.flatMap((s) => s.items)
        .find((it) => it.id === itemId);
      if (!item || !itemShows(item, key)) throw new EngineError('not_found', 'link not found');
    }
    return { b, manifest: readBuildManifest(artifacts, b) };
  }

  return {
    async resolve(editionId, ref, itemId) {
      const m = typeof ref === 'string' ? REF.exec(ref) : null;
      if (!m) throw new EngineError('bad_request', 'invalid link ref');
      const key = m[1];
      const { manifest } = access(editionId, key, itemId);
      const e = manifest.links[key];
      if (!e) throw new EngineError('not_found', 'link not found');
      const r = manifest.refs.find((x) => x.n === e.n);
      const fallback = r ? gmailUrl(r.account, r.gmailId) : null;
      const stored = safeHref(e.href, e.sensitive);
      if (stored) return { ok: true, href: stored };                // a text link: its target is in the manifest
      if (!resolvable(e) || !r) return { ok: false, reason: 'unsafe', gmailUrl: fallback };
      let full: unknown;
      try {
        full = await d.gmail.getFull(r.account, r.gmailId);
      } catch {
        return { ok: false, reason: 'unavailable', gmailUrl: fallback };
      }
      if (full === null) return { ok: false, reason: 'unavailable', gmailUrl: fallback };
      let links: ExtractedLink[];
      try {
        links = extractMessageLinks(full).links;
      } catch {
        return { ok: false, reason: 'unavailable', gmailUrl: fallback };
      }
      const hit = links.find((l) => linkId(d.key, l.href) === e.id);
      if (!hit) return { ok: false, reason: 'mismatch', gmailUrl: fallback };
      const href = safeHref(hit.href);
      return href ? { ok: true, href } : { ok: false, reason: 'unsafe', gmailUrl: fallback };
    },
  };
}
