import { EngineError } from '../errors.ts';
import { linkId } from '../text/links.ts';
import { UNSUBSCRIBE_VERSION, findUnsubscribe, unsubscribeCandidates } from '../text/unsubscribe.ts';
import type { Clock, Db, GmailPort, LinkResolveDto, UnsubscribeOptionDto, UnsubscribeService } from '../types.ts';
import { gmailUrl, safeHref } from './assemble.ts';
import type { EngineQueries } from './queries.ts';

// V0.2 "Odhlášení newsletteru" (.devdoc/ReMail_V0.2_Odhlaseni_newsletteru_zadani.md):
//  - the sync (and a build that reads the originals for links) records with every message whether its original carries an
//    unsubscribe link: only the HMAC of the target and its source, never the target;
//  - the dialog of the 'overrated' feedback asks for the newsletters of the item that have one (DB only);
//  - a click asks resolve(): the original is read again from Gmail, the candidate with the matching HMAC is returned and
//    the browser opens it in a new tab. The server never opens, prefetches or checks the target; no model or research
//    agent ever gets it. Independent of the feedback itself.

export interface UnsubscribeRecord { linkId: string | null; source: 'header' | 'html' | 'text' | null }

// Detection result of one original (pure apart from the key). Never throws.
export function detectUnsubscribe(key: Buffer, full: unknown): UnsubscribeRecord {
  try {
    const c = findUnsubscribe(full);
    return c ? { linkId: linkId(key, c.href), source: c.source } : { linkId: null, source: null };
  } catch {
    return { linkId: null, source: null };
  }
}

// Stores the detection of a message; an existing row of the same or a newer version is kept.
export function recordUnsubscribe(db: Db, seq: number, r: UnsubscribeRecord, now: number): void {
  db.run(
    `INSERT INTO message_unsubscribe (seq, link_id, source, version, detected_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (seq) DO UPDATE SET link_id = excluded.link_id, source = excluded.source, version = excluded.version,
       detected_at = excluded.detected_at WHERE excluded.version > message_unsubscribe.version`,
    seq, r.linkId, r.source, UNSUBSCRIBE_VERSION, now,
  );
}

export const hasUnsubscribeRecord = (db: Db, seq: number): boolean =>
  db.get('SELECT 1 AS x FROM message_unsubscribe WHERE seq = ? AND version >= ?', seq, UNSUBSCRIBE_VERSION) !== undefined;

export interface UnsubscribeDeps {
  db: Db;
  clock: Clock;
  queries: Pick<EngineQueries, 'view' | 'manifest'>;
  gmail: Pick<GmailPort, 'getFull'>;
  key: Buffer;
}

// Sender address of a From header ("Name <a@b>" → a@b), lower case; for deduplication of one newsletter.
const senderKey = (from: string) => (/<([^<>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();

interface Option extends UnsubscribeOptionDto { account: string; gmailId: string; internalDate: number; linkId: string }

export function createUnsubscribeService(d: UnsubscribeDeps): UnsubscribeService {
  const { db } = d;

  // Newsletters of a visible item with a detected link, in the order of its sources; one per sender (the newest source of
  // the sender wins: its link is the most likely to still work).
  function options(editionId: number, itemId: string): Option[] {
    if (!Number.isInteger(editionId) || editionId <= 0) throw new EngineError('not_found', 'edition not found');
    if (typeof itemId !== 'string') throw new EngineError('bad_request', 'invalid itemId');
    const item = d.queries.view(editionId).sections.flatMap((s) => s.items).find((it) => it.id === itemId);
    if (!item) throw new EngineError('not_found', 'item not found');
    const manifest = d.queries.manifest(editionId);
    const bySender = new Map<string, Option>();
    const seen = new Set<number>();
    for (const s of item.sources) {
      if (seen.has(s.n)) continue;                       // snippets of one message
      seen.add(s.n);
      const r = manifest.refs.find((x) => x.n === s.n);
      if (!r) continue;
      const row = db.get<{ link_id: string; source: 'header' | 'html' | 'text' }>(
        'SELECT link_id, source FROM message_unsubscribe WHERE seq = ? AND link_id IS NOT NULL', r.seq);
      if (!row) continue;
      const o: Option = { ref: s.ref, from: s.from, source: row.source, account: r.account, gmailId: r.gmailId,
        internalDate: r.internalDate, linkId: row.link_id };
      const k = senderKey(s.from);
      const prev = bySender.get(k);
      if (!prev || o.internalDate > prev.internalDate) bySender.set(k, o);
    }
    return [...bySender.values()];
  }

  return {
    options(editionId, itemId) {
      return options(editionId, itemId).map(({ ref, from, source }) => ({ ref, from, source }));
    },

    async resolve(editionId, itemId, ref) {
      if (typeof ref !== 'string') throw new EngineError('bad_request', 'invalid ref');
      const o = options(editionId, itemId).find((x) => x.ref === ref);
      if (!o) throw new EngineError('not_found', 'unsubscribe link not found');
      const fallback = gmailUrl(o.account, o.gmailId);
      let full: unknown;
      try {
        full = await d.gmail.getFull(o.account, o.gmailId);
      } catch {
        return { ok: false, reason: 'unavailable', gmailUrl: fallback };
      }
      if (full === null) return { ok: false, reason: 'unavailable', gmailUrl: fallback };
      const hit = unsubscribeCandidates(full).find((c) => linkId(d.key, c.href) === o.linkId);
      if (!hit) return { ok: false, reason: 'mismatch', gmailUrl: fallback } satisfies LinkResolveDto;
      const href = safeHref(hit.href);
      return href ? { ok: true, href } : { ok: false, reason: 'unsafe', gmailUrl: fallback };
    },
  };
}
