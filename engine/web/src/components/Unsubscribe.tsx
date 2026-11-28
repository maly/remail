// V0.2 "Odhlášení newsletteru": offered only inside the dialog of the "Nadhodnoceno" feedback, never in the edition
// itself. The list of newsletters comes from the DB (no Gmail call); a click asks the server, which reads the original
// again and returns the verified target, and the browser opens it in a new tab. Opening the page is not an
// unsubscription: the reader finishes it on the sender's page. Independent of sending the feedback.
import { useEffect, useState } from 'react';
import type { LinkResolveDto, UnsubscribeOptionDto } from '../../../src/types.ts';
import { LINK_REL, safeGmailHref, safeHref } from '@/lib/safe';
import { openInNewTab } from './RichText';
import { Button } from './ui/button';

export interface UnsubscribeApi {
  options(editionId: number, itemId: string): Promise<UnsubscribeOptionDto[]>;
  resolve(editionId: number, itemId: string, ref: string): Promise<LinkResolveDto>;
}

/** Display name of a From header: "Alfa Novinky <news@alfa.example>" → "Alfa Novinky"; else the address. */
export function senderName(from: string): string {
  const m = /^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/.exec(from);
  return (m ? (m[1].trim() || m[2].trim()) : from.trim()) || 'neznámý odesílatel';
}

type State = { s: 'idle' } | { s: 'busy' } | { s: 'opened'; href: string } | { s: 'fail'; gmail: string | null };

function UnsubscribeButton({ api, editionId, itemId, option, label }:
  { api: UnsubscribeApi; editionId: number; itemId: string; option: UnsubscribeOptionDto; label: string }) {
  const [st, setSt] = useState<State>({ s: 'idle' });
  const click = async () => {
    if (st.s === 'busy') return;
    setSt({ s: 'busy' });
    try {
      const r = await api.resolve(editionId, itemId, option.ref);
      const href = r.ok ? safeHref(r.href) : null;
      if (href) {
        setSt({ s: 'opened', href });
        openInNewTab(href);
      } else {
        setSt({ s: 'fail', gmail: r.ok ? null : safeGmailHref(r.gmailUrl) });
      }
    } catch {
      setSt({ s: 'fail', gmail: null });
    }
  };
  return (
    <div className="grid gap-1">
      <Button type="button" variant="outline" disabled={st.s === 'busy'} aria-busy={st.s === 'busy'} onClick={() => void click()}
        title="Odhlašovací odkaz se ověří proti originálu e-mailu a otevře v nové záložce">
        {st.s === 'busy' ? 'Ověřuji odkaz…' : label}
      </Button>
      {st.s === 'opened' && (
        <p className="m-0 text-sm" role="status">
          Stránka odesílatele se otevřela v nové záložce; odhlášení dokončete tam.{' '}
          <a className="lnk" href={st.href} target="_blank" rel={LINK_REL} referrerPolicy="no-referrer">Otevřít znovu</a>
        </p>
      )}
      {st.s === 'fail' && (
        <p className="warn-text m-0 text-sm" role="status">
          Odhlašovací odkaz se nepodařilo ověřit v originálu.
          {st.gmail && <> <a className="lnk" href={st.gmail} target="_blank" rel={LINK_REL} referrerPolicy="no-referrer">Otevřít e-mail v Gmailu</a></>}
        </p>
      )}
    </div>
  );
}

export function UnsubscribeOffer({ api, editionId, itemId }: { api: UnsubscribeApi; editionId: number; itemId: string }) {
  const [options, setOptions] = useState<UnsubscribeOptionDto[]>([]);
  useEffect(() => {
    let live = true;
    api.options(editionId, itemId).then((o) => { if (live) setOptions(o); }, () => {});   // no offer when it fails
    return () => { live = false; };
  }, [api, editionId, itemId]);
  if (!options.length) return null;
  const single = options.length === 1;
  return (
    <section className="grid gap-2 border-t pt-3" aria-label="Odhlášení newsletteru">
      {single
        ? <p className="m-0 text-sm">Newsletter: {senderName(options[0].from)}</p>
        : <p className="m-0 text-sm">Položka vychází z více newsletterů; odhlásit se můžete z každého zvlášť.</p>}
      {options.map((o) => (
        <UnsubscribeButton key={o.ref} api={api} editionId={editionId} itemId={itemId} option={o}
          label={single ? 'Odhlásit mě z tohoto newsletteru' : `Odhlásit mě z newsletteru ${senderName(o.from)}`} />
      ))}
    </section>
  );
}
