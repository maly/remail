import { useEffect, useState } from 'react';
import type { BootstrapDto } from '../../../src/types.ts';
import { ApiError, type Api } from '@/api';
import { formatDateTime, fromPragueInput, toPragueInput } from '@/lib/format';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogTitle, AlertDialogTrigger,
} from './ui/alert-dialog';

/** Proposal from the architecture doc §7; never confirmed automatically. */
const PROPOSED_BOUNDARY = Date.UTC(2026, 10, 19, 6, 0);

const STATUS_TEXT: Record<BootstrapDto['status'], string> = {
  none: 'Engine ještě nemá převzaté zpracované zprávy z T20 (cli import-t20).',
  imported: 'Zprávy z T20 jsou převzaté. Další krok je aktivační kontrola schránek.',
  scanned: 'Aktivační kontrola proběhla. Zkontrolujte report a potvrďte hranici historické pošty.',
  resolved: 'Inicializace je dokončená.',
};

/** Shown only until the bootstrap is resolved (doc §7): report, activation scan and the boundary confirmation. */
export function BootstrapPanel({ api, onChanged }: { api: Api; onChanged(): void }) {
  const [dto, setDto] = useState<BootstrapDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState(toPragueInput(PROPOSED_BOUNDARY));
  useEffect(() => { api.bootstrap().then(setDto, (e: Error) => setError(e.message)); }, [api]);
  const run = async (fn: () => Promise<BootstrapDto>) => {
    setBusy(true);
    setError(null);
    try { setDto(await fn()); onChanged(); } catch (e) {
      setError(e instanceof ApiError && e.code === 'stale_report' ? 'Report se mezitím změnil. Zkontrolujte ho znovu.' : (e as Error).message);
    } finally { setBusy(false); }
  };
  if (!dto) return error ? <div className="boot warn-text">Stav inicializace nelze načíst: {error}</div> : null;
  if (dto.status === 'resolved') return null;
  const boundary = fromPragueInput(input);
  const boundaryOk = boundary !== null && (dto.activationFrom === null || boundary >= dto.activationFrom);
  return (
    <section className="boot" aria-label="Inicializace">
      <div className="eyebrow">Inicializace · {dto.status}</div>
      <h2>Před prvním vydáním</h2>
      <p className="m-0">{STATUS_TEXT[dto.status]}</p>
      <p className="meta">
        Převzato z T20: {dto.t20Count} · aktivace od {dto.activationFrom ? formatDateTime(dto.activationFrom) : '–'} ·
        čeká {dto.counts.pending}, historické {dto.counts.historical}, z T20 {dto.counts.processed_t20}.
        Jev: podmínky zpracování dat zatím nedoloženy.
      </p>
      {dto.report !== null && (
        <details>
          <summary className="link-btn">Report aktivační kontroly{dto.reportSha256 ? ` (${dto.reportSha256.slice(0, 12)}…)` : ''}</summary>
          <pre>{JSON.stringify(dto.report, null, 2)}</pre>
        </details>
      )}
      <div className="row mt-3">
        {(dto.status === 'imported' || dto.status === 'scanned') && (
          <ConfirmButton label={dto.status === 'scanned' ? 'Zopakovat aktivační kontrolu' : 'Spustit aktivační kontrolu'} disabled={busy}
            title="Aktivační kontrola" body="Projde všechny schránky (jen čtení) a založí synchronizační kurzory. Může trvat několik minut."
            onConfirm={() => run(() => api.bootstrapScan())} />
        )}
        {dto.status === 'scanned' && dto.reportSha256 && (
          <>
            <label className="text-[13px]">Hranice historické pošty (Praha){' '}
              <input type="datetime-local" value={input} onChange={(e) => setInput(e.target.value)} />
            </label>
            <ConfirmButton label="Potvrdit hranici" disabled={busy || !boundaryOk} title="Potvrdit hranici"
              body={`Zprávy přijaté před ${boundary !== null ? formatDateTime(boundary) : '–'} budou označené jako historické a do vydání nepůjdou. Hranici nelze později změnit.`}
              onConfirm={() => boundary !== null && run(() => api.bootstrapBoundary(boundary, dto.reportSha256 as string))} />
          </>
        )}
      </div>
      {error && <p className="warn-text mb-0">{error}</p>}
    </section>
  );
}

function ConfirmButton({ label, title, body, disabled, onConfirm }: {
  label: string; title: string; body: string; disabled: boolean; onConfirm(): void;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild><button type="button" className="secondary" disabled={disabled}>{label}</button></AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{body}</AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel>Zrušit</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>Potvrdit</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
