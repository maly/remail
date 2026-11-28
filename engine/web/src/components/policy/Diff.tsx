import { useMemo } from 'react';
import { foldLines, lineDiff, wordDiff } from '@/lib/diff';

// Diff views of "Kalibrace redakce": text only (React text nodes in <del>/<ins>), never HTML.

/** Word diff of a proposal: the original passage and the proposed (or edited) wording in one flowing text. */
export function WordDiff({ original, proposed, label = 'Změna textu' }: { original: string; proposed: string; label?: string }) {
  const { ops, fallback } = useMemo(() => wordDiff(original, proposed), [original, proposed]);
  return (
    <div className="pol-diff" role="group" aria-label={label}>
      <div className="pol-diff-legend" aria-hidden="true"><del>odebráno</del> <ins>přidáno</ins></div>
      <p className="pol-diff-text" data-testid="word-diff">
        {ops.map((o, k) => (o.op === 'del' ? <del key={k}>{o.text}</del> : o.op === 'ins' ? <ins key={k}>{o.text}</ins> : <span key={k}>{o.text}</span>))}
      </p>
      {fallback && <p className="meta">Text je příliš dlouhý pro podrobné porovnání; zobrazuje se celý původní a celý nový úsek.</p>}
    </div>
  );
}

/** Line diff of two versions of a document, unchanged parts folded to three lines of context. */
export function LineDiff({ before, after, label }: { before: string; after: string; label: string }) {
  const { lines, fallback } = useMemo(() => lineDiff(before, after), [before, after]);
  const hunks = useMemo(() => foldLines(lines), [lines]);
  const changed = lines.filter((l) => l.op !== 'eq').length;
  return (
    <div className="pol-lines" role="group" aria-label={label} data-testid="line-diff">
      {changed === 0 ? <p className="meta">Texty jsou shodné.</p> : hunks.map((h, k) => (h.kind === 'skip' ? (
        <div key={k} className="pol-line skip">… {h.count === 1 ? '1 nezměněný řádek' : `${h.count} nezměněných řádků`} …</div>
      ) : h.lines.map((l, j) => (
        <div key={`${k}.${j}`} className={`pol-line ${l.op}`}>
          <span className="pol-line-sign" aria-hidden="true">{l.op === 'del' ? '−' : l.op === 'ins' ? '+' : ' '}</span>
          {l.op === 'del' ? <del>{l.line || ' '}</del> : l.op === 'ins' ? <ins>{l.line || ' '}</ins> : <span>{l.line || ' '}</span>}
        </div>
      ))))}
      {fallback && <p className="meta">Dokument je příliš dlouhý pro podrobné porovnání; změněná část se zobrazuje celá.</p>}
    </div>
  );
}
