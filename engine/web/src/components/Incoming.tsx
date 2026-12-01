import type { DoneMessageDto, IncomingDto } from '../../../src/types.ts';
import { formatShort } from '@/lib/format';
import { ageText, useMinuteTick } from './AuthMessages';
import { DoneMessages, MessageDoneButton, msgKey, type MessageDoneActions } from './DoneMessages';

// V0.2 "Příchozí pošta": what arrived since the last edition and was not handled yet – subject, sender, account and age
// only (masked on the server like the login panel; codes never show). Refreshed by the App when StatusDto.incomingRev
// changes. "Vyřízeno" archives one message in Gmail and keeps it out of the next edition.

export function Incoming({ data, done, actions, clockSkew = 0 }: {
  data: IncomingDto | null; done: DoneMessageDto[]; actions: MessageDoneActions; clockSkew?: number;
}) {
  const now = useMinuteTick() - clockSkew;
  if (data === null) return <p className="meta"><span className="spin" />Načítám…</p>;
  return (
    <>
      <section className="incoming" aria-label="Příchozí pošta">
        {data.items.length === 0 ? (
          <p className="meta">Vše zpracováno – nic nového od posledního vydání.</p>
        ) : (
          <ul>
            {data.items.map((m) => (
              <li key={msgKey(m)} className="incoming-row">
                <div className="body">
                  <span className="s">{m.subject || '(bez předmětu)'}{m.auth && <span className="badge">kód</span>}</span>
                  <span className="meta">{m.from} · {m.account} · <span className="age">{ageText(now - m.receivedAt)}</span>{' '}
                    <span className="nowrap">({formatShort(m.receivedAt)})</span>
                    {m.content === 'retrying' && ' · obsah se ještě načítá'}</span>
                </div>
                <MessageDoneButton account={m.account} gmailId={m.gmailId} actions={actions} />
              </li>
            ))}
          </ul>
        )}
        {data.total > data.items.length && (
          <p className="meta">Zobrazeno {data.items.length} nejnovějších z {data.total}.</p>
        )}
      </section>
      <DoneMessages items={done} actions={actions} />
    </>
  );
}
