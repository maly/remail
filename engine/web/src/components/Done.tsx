import type { DoneSourceDto, DoneStateDto } from '../../../src/types.ts';

// V0.2 "Vyřízeno": the reader marks an item handled and its source messages leave the Gmail Inbox. Only explicit clicks;
// the item disappears from the edition only when every source is archived ('done'). Partial results show the real state
// of every source with "finish" and "revert" actions.

export interface DoneControl {
  state: DoneStateDto | null;               // active operation of the item (null = not handled)
  pending: boolean;                         // a request of this item is in flight
  onDone(): void;                           // mark / finish archiving
  onUndo(): void;                           // revert
}

const ARCHIVE_TEXT: Record<DoneSourceDto['archive'], string> = {
  pending: 'čeká', removed: 'archivováno', already: 'už nebylo v Doručené poště', gone: 'zpráva už v Gmailu není', failed: 'nepodařilo se archivovat',
};
const RESTORE_TEXT: Record<NonNullable<DoneSourceDto['restore']>, string> = {
  restored: 'vráceno do Doručené pošty', kept: 'zůstává archivováno (jiná vyřízená položka)', not_needed: 'beze změny',
  failed: 'nepodařilo se vrátit',
};

function errorText(s: DoneSourceDto): string | null {
  if (s.errorCode === 'insufficient_scope') return 'účet nemá oprávnění měnit štítky – je potřeba ho znovu autorizovat';
  if (s.errorCode === 'invalid_grant') return 'autorizace účtu vypršela';
  if (s.errorCode === 'interrupted') return 'operace byla přerušena';
  return s.error;
}

/** The action in the item's footer: "Vyřízeno" (or the running state). Hidden while a partial operation is shown. */
export function DoneButton({ control }: { control: DoneControl }) {
  const st = control.state?.status;
  if (st === 'partial' || st === 'undo_partial' || st === 'done') return null;
  const busy = control.pending || st === 'archiving' || st === 'restoring';
  return (
    <button type="button" className="done-btn" disabled={busy} onClick={control.onDone}
      title="Archivovat zdrojové e-maily v Gmailu (odebrat z Doručené pošty) a skrýt položku z vydání">
      {busy ? (st === 'restoring' ? 'Vracím…' : 'Archivuji…') : 'Vyřízeno'}
    </button>
  );
}

/** Shown on a handled item (expanded in "Vyřízeno (N)") or on an item whose operation did not finish. */
export function DoneState({ control }: { control: DoneControl }) {
  const s = control.state;
  if (!s) return null;
  if (s.status === 'done') {
    return (
      <div className="done-state" role="status">
        <span>Vyřízeno · zdrojové e-maily jsou archivované v Gmailu</span>
        <button type="button" className="link-btn" disabled={control.pending} onClick={control.onUndo}>Vrátit</button>
      </div>
    );
  }
  if (s.status !== 'partial' && s.status !== 'undo_partial') return null;
  const archiving = s.status === 'partial';
  return (
    <div className="done-state warn" role="alert" data-done={s.status}>
      <strong>{archiving ? 'Archivace se nepodařila u všech zdrojů – položka není vyřízená.' : 'Vrácení se nepodařilo dokončit.'}</strong>
      <ul>
        {s.sources.map((x) => {
          const err = (archiving ? x.archive === 'failed' : x.restore === 'failed') ? errorText(x) : null;
          const reauth = x.errorCode === 'insufficient_scope' || x.errorCode === 'invalid_grant';
          return (
            <li key={`${x.account}/${x.gmailId}`}>
              {x.ref} · {x.account}: {archiving || x.restore === null ? ARCHIVE_TEXT[x.archive] : RESTORE_TEXT[x.restore]}
              {err && <> – {err}</>}
              {reauth && <> · <a href={`/auth/google?hint=${encodeURIComponent(x.account)}`}>Znovu autorizovat</a></>}
            </li>
          );
        })}
      </ul>
      <div className="done-actions">
        <button type="button" disabled={control.pending} onClick={control.onDone}>{archiving ? 'Dokončit archivaci' : 'Ponechat vyřízené'}</button>
        <button type="button" disabled={control.pending} onClick={control.onUndo}>{archiving ? 'Vrátit' : 'Vrátit znovu'}</button>
      </div>
    </div>
  );
}
