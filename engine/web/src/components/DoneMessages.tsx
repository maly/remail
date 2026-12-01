import type { DoneMessageDto } from '../../../src/types.ts';

// V0.2 "Příchozí pošta": single messages the reader handled in the last 24 h (the incoming list shows all of them,
// the login panel only authentication messages). A message leaves the Gmail Inbox on "Vyřízeno" and comes back on
// "Zrušit vyřízení"; partial results ("Dokončit") and failed reverts show the reason. Text only, never HTML.

export const msgKey = (m: { account: string; gmailId: string }) => `${m.account}/${m.gmailId}`;

export interface MessageDoneActions {
  pending: ReadonlySet<string>;             // keys with a request in flight
  onDone(account: string, gmailId: string): void;
  onUndo(account: string, gmailId: string): void;
}

export function doneMessageError(m: Pick<DoneMessageDto, 'errorCode' | 'error'>): string | null {
  if (m.errorCode === 'insufficient_scope') return 'účet nemá oprávnění měnit štítky – je potřeba ho znovu autorizovat';
  if (m.errorCode === 'invalid_grant') return 'autorizace účtu vypršela';
  if (m.errorCode === 'interrupted') return 'operace byla přerušena';
  return m.error;
}

/** "Vyřízeno" for one message (incoming row, login card). */
export function MessageDoneButton({ account, gmailId, actions }: { account: string; gmailId: string; actions: MessageDoneActions }) {
  const busy = actions.pending.has(msgKey({ account, gmailId }));
  return (
    <button type="button" className="done-btn" disabled={busy} onClick={(e) => { e.stopPropagation(); actions.onDone(account, gmailId); }}
      title="Archivovat e-mail v Gmailu (odebrat z Doručené pošty); do vydání už nepůjde">
      {busy ? 'Archivuji…' : 'Vyřízeno'}
    </button>
  );
}

export function DoneMessages({ items, actions, label = 'Vyřízené zprávy' }: { items: DoneMessageDto[]; actions: MessageDoneActions; label?: string }) {
  if (items.length === 0) return null;
  return (
    <section className="done-msgs" aria-label={label}>
      <h3>Vyřízeno ({items.length})</h3>
      <ul>
        {items.map((m) => {
          const busy = actions.pending.has(msgKey(m));
          const err = m.status === 'partial' || m.status === 'undo_partial' ? doneMessageError(m) : null;
          return (
            <li key={msgKey(m)}>
              <span className="s">{m.subject || '(bez předmětu)'}</span>
              <span className="meta">{m.from} · {m.account}</span>
              {err && <span className="warn-text">{m.status === 'partial' ? 'Nepodařilo se archivovat' : 'Nepodařilo se vrátit'}: {err}</span>}
              <span className="acts">
                {m.status === 'partial' && (
                  <button type="button" className="link-btn" disabled={busy} onClick={() => actions.onDone(m.account, m.gmailId)}>Dokončit</button>
                )}
                <button type="button" className="link-btn" disabled={busy} onClick={() => actions.onUndo(m.account, m.gmailId)}>
                  {busy ? 'Pracuji…' : 'Zrušit vyřízení'}
                </button>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
