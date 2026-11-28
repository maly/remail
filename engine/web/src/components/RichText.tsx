// Mail-derived text is rendered only as React text nodes. A link becomes <a> only when its href is http(s);
// otherwise it stays plain text ("odkaz v originálu"), exactly like the K3/4 renderer.
// Korekce odkazů: a link of the HTML part has no stored target (`resolve`). Only a click asks the server, which reads the
// original from Gmail again and verifies the target; nothing is fetched while rendering, no prefetch.
import { createContext, useContext, useState, type ReactNode } from 'react';
import type { LinkResolveDto, TextSeg } from '../../../src/types.ts';
import { LINK_REL, safeGmailHref, safeHref } from '@/lib/safe';
import { splitByRange } from '@/lib/segments';

export type ResolveLinkFn = (editionId: number, ref: string, itemId: string) => Promise<LinkResolveDto>;
/** The API call that resolves a link (App), and the editorial item the link is shown in (Item). */
export const LinkApiContext = createContext<ResolveLinkFn | null>(null);
export const LinkScopeContext = createContext<{ editionId: number; itemId: string } | null>(null);

// Opens a verified target like an ordinary link click (new tab, no opener, no referrer).
export function openInNewTab(href: string): void {
  const a = document.createElement('a');
  a.href = href;
  a.target = '_blank';
  a.rel = LINK_REL;
  a.referrerPolicy = 'no-referrer';
  a.click();
}

type ResolveState = { s: 'idle' } | { s: 'busy' } | { s: 'ok'; href: string } | { s: 'fail'; gmail: string | null };

export function ResolvableLink({ refKey, label, fallbackLabel = '↗ odkaz' }: { refKey: string; label: string; fallbackLabel?: string }) {
  const resolve = useContext(LinkApiContext);
  const scope = useContext(LinkScopeContext);
  const [st, setSt] = useState<ResolveState>({ s: 'idle' });
  const text = label.trim() || fallbackLabel;
  if (!resolve || !scope) return <SafeLink href={null} label={label} />;
  if (st.s === 'ok') return <a className="lnk" href={st.href} target="_blank" rel={LINK_REL} referrerPolicy="no-referrer">{text}</a>;
  if (st.s === 'fail') {
    return (
      <span className="nolink" role="status">
        {text}: odkaz se nepodařilo ověřit v originálu
        {st.gmail && <> · <a className="lnk" href={st.gmail} target="_blank" rel={LINK_REL} referrerPolicy="no-referrer">otevřít v Gmailu</a></>}
      </span>
    );
  }
  const onClick = async () => {
    if (st.s === 'busy') return;
    setSt({ s: 'busy' });
    try {
      const r = await resolve(scope.editionId, refKey, scope.itemId);
      const href = r.ok ? safeHref(r.href) : null;
      if (href) {
        setSt({ s: 'ok', href });
        openInNewTab(href);
      } else {
        setSt({ s: 'fail', gmail: r.ok ? null : safeGmailHref(r.gmailUrl) });
      }
    } catch {
      setSt({ s: 'fail', gmail: null });
    }
  };
  return (
    <button type="button" className="lnk lnk-btn" aria-busy={st.s === 'busy'} title="Cíl odkazu se ověří proti originálu e-mailu"
      onClick={() => void onClick()}>
      {text}
    </button>
  );
}

export function SafeLink({ href, label, fallbackLabel = '↗ odkaz', resolve, refKey }:
  { href: string | null; label: string; fallbackLabel?: string; resolve?: boolean; refKey?: string }) {
  const h = safeHref(href);
  const text = label.trim() || fallbackLabel;
  if (!h && resolve && refKey) return <ResolvableLink refKey={refKey} label={label} fallbackLabel={fallbackLabel} />;
  if (!h) {
    return <span className="nolink" title="Odkaz je dostupný jen v originálu e-mailu">
      {label.trim() ? `${label.trim()} – odkaz jen v originálu` : 'odkaz jen v originálu'}
    </span>;
  }
  return <a className="lnk" href={h} target="_blank" rel={LINK_REL} referrerPolicy="no-referrer">{text}</a>;
}

function seg(s: TextSeg, key: number): ReactNode {
  return s.t === 'text' ? s.v : <SafeLink key={key} href={s.href} label={s.label} resolve={s.resolve} refKey={s.ref} />;
}

export function RichText({ segs }: { segs: TextSeg[] }) {
  return <>{segs.map((s, i) => (s.t === 'text' ? <span key={i}>{s.v}</span> : seg(s, i)))}</>;
}

/** Source body with the snippet range highlighted. */
export function MarkedText({ segs, range }: { segs: TextSeg[]; range: { start: number; end: number } | null }) {
  const parts = splitByRange(segs, range);
  return <>{parts.map((p, i) => (p.marked ? <mark key={i} data-snippet="">{seg(p.seg, i)}</mark> : <span key={i}>{seg(p.seg, i)}</span>))}</>;
}
