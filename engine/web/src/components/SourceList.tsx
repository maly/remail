import type { EditionView, SourceRow } from '../../../src/types.ts';
import { formatShort } from '@/lib/format';
import { segsToPlain } from '@/lib/segments';

/** "Všechny zprávy": the whole snapshot including messages the editor did not use, with links to the items citing them. */
export function SourceList({ rows, view, onSource, onMissing, onItem, given }: {
  rows: SourceRow[] | null; view: EditionView; onSource(ref: string): void; onMissing(ref: string, label: string): void;
  onItem(itemId: string): void; given: ReadonlySet<string>;
}) {
  if (!rows) return <p className="meta"><span className="spin" />Načítám seznam zpráv…</p>;
  const titles = new Map(view.sections.flatMap((s) => s.items.map((it) => [it.id, segsToPlain(it.title)] as const)));
  const unused = rows.filter((r) => r.citedBy.length === 0).length;
  return (
    <div>
      <p>
        Všech {rows.length} přijatých zpráv tohoto vydání tak, jak přišly, bez výběru redaktora.
        {unused > 0 && <span className="meta"> Redaktor nepoužil {unused}.</span>}
      </p>
      <table className="list">
        <thead>
          <tr><th>Ref</th><th>Přijato</th><th className="from">Odesílatel</th><th>Předmět</th><th>Citováno v</th><th /></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.ref} data-ref={r.ref}>
              <td className="ref">{r.ref}{r.snippets ? <span className="meta"> ({r.snippets} úseků)</span> : null}</td>
              <td className="t">{formatShort(r.receivedAt)}</td>
              <td className="from">{r.from}</td>
              <td className="subj"><button type="button" className="subj-link" onClick={() => onSource(r.ref)}>{r.subject || '(bez předmětu)'}</button></td>
              <td className="cited-cell">
                {r.citedBy.length === 0 ? <span className="unused">nepoužito</span> : (
                  <span className="cited">
                    {r.citedBy.map((id) => (
                      <button key={id} type="button" onClick={() => onItem(id)} title={titles.get(id)}>
                        {truncate(titles.get(id) ?? id, 48)}
                      </button>
                    ))}
                  </span>
                )}
              </td>
              <td className="act">
                <div className="fb">
                <button type="button" className={given.has(`missing:${r.ref}`) ? 'on' : undefined}
                  aria-pressed={given.has(`missing:${r.ref}`)} onClick={() => onMissing(r.ref, `${r.ref} · ${r.subject || '(bez předmětu)'}`)}
                  title="Nahlásit, že se sdělení z této zprávy nedostalo do vydání">
                  Chybí něco?
                </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
