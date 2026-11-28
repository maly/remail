import { useEffect, useState } from 'react';
import type { AuthDetailDto, AuthMessageDto } from '../../../src/types.ts';
import type { Api } from '@/api';
import { formatShort, plural } from '@/lib/format';
import { LINK_REL, safeGmailHref, safeHref } from '@/lib/safe';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog';
import { Button } from './ui/button';

// A code or link is usually useful for minutes: fresh messages are cards, older ones (up to 24 h) fold into one line.
const FRESH_MS = 15 * 60_000;

function useMinuteTick(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const h = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(h);
  }, []);
  return now;
}

const ageText = (ms: number): string => {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 1) return 'právě teď';
  if (min < 60) return `před ${min} min`;
  const h = Math.floor(min / 60);
  return `před ${h} h`;
};

/** New authentication messages (Jev: Autentizace, last 24 h). The list carries no codes. */
export function AuthMessages({ items, api, clockSkew = 0 }: { items: AuthMessageDto[]; api: Api; clockSkew?: number }) {
  const [open, setOpen] = useState<AuthMessageDto | null>(null);
  const now = useMinuteTick() - clockSkew;
  if (items.length === 0) return null;
  const fresh = items.filter((m) => now - m.receivedAt < FRESH_MS);
  const older = items.filter((m) => now - m.receivedAt >= FRESH_MS);
  const card = (m: AuthMessageDto) => (
    <button key={`${m.account}/${m.gmailId}`} type="button" className="auth-card" onClick={() => setOpen(m)}>
      <span className="s">{m.subject || '(bez předmětu)'}</span>
      <span className="meta"><span className="age">{ageText(now - m.receivedAt)}</span> · {m.from} · {m.account} ·{' '}
        <span className="nowrap">{formatShort(m.receivedAt)}</span></span>
      <span className="auth-hint">Zobrazit kód a odkaz</span>
    </button>
  );
  return (
    <section className="auth" aria-label="Přihlašovací a ověřovací zprávy">
      <h2>Přihlášení a ověření</h2>
      {fresh.length > 0 && <div className="auth-cards">{fresh.map(card)}</div>}
      {older.length > 0 && (
        <details className="auth-older">
          <summary>{fresh.length > 0 ? 'Starší' : 'Za posledních 24 hodin'}: {plural(older.length, 'zpráva', 'zprávy', 'zpráv')}</summary>
          <div className="auth-cards">{older.map(card)}</div>
        </details>
      )}
      <Dialog open={open !== null} onOpenChange={(o) => { if (!o) setOpen(null); }}>
        {open && <AuthDetailDialog msg={open} api={api} />}
      </Dialog>
    </section>
  );
}

function AuthDetailDialog({ msg, api }: { msg: AuthMessageDto; api: Api }) {
  const [detail, setDetail] = useState<AuthDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.authDetail(msg.account, msg.gmailId).then((d) => { if (live) setDetail(d); }, (e: Error) => { if (live) setError(e.message); });
    // Codes live only in this component's state and disappear when the dialog closes.
    return () => { live = false; setDetail(null); };
  }, [api, msg.account, msg.gmailId]);
  const copy = (c: string) => {
    void navigator.clipboard?.writeText(c).then(() => setCopied(c), () => setCopied(null));
  };
  const gmail = safeGmailHref(detail?.gmailUrl);
  return (
    <DialogContent>
      <DialogTitle>{msg.subject || '(bez předmětu)'}</DialogTitle>
      <DialogDescription>{msg.from} · {msg.account} · {formatShort(msg.receivedAt)}</DialogDescription>
      {error && <p className="warn-text m-0">Detail se nepodařilo načíst: {error}</p>}
      {!detail && !error && <p className="meta m-0"><span className="spin" />Načítám…</p>}
      {detail && (
        <>
          {detail.codes.length > 0 ? detail.codes.map((c) => (
            <div key={c} className="flex items-center gap-3">
              <span className="code" data-testid="auth-code">{c}</span>
              <Button size="sm" variant="outline" onClick={() => copy(c)}>{copied === c ? 'Zkopírováno' : 'Kopírovat'}</Button>
            </div>
          )) : <p className="meta m-0">Kód nebyl ve zprávě nalezen.</p>}
          {detail.links.map((l, i) => {
            const h = safeHref(l.href);
            return h ? (
              <a key={i} href={h} target="_blank" rel={LINK_REL} referrerPolicy="no-referrer" className="text-sm">
                {l.sensitive ? 'Přihlašovací odkaz ↗ (otevřete jen, pokud jste o přihlášení žádali)' : 'Odkaz ze zprávy ↗'}
              </a>
            ) : null;
          })}
          {gmail && <a href={gmail} target="_blank" rel={LINK_REL} referrerPolicy="no-referrer" className="text-sm">Otevřít originál v Gmailu</a>}
        </>
      )}
    </DialogContent>
  );
}
