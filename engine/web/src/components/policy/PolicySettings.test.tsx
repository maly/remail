import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '@/api';
import { policyApi } from '@/mocks/policyApi';
import { PolicySettings } from './PolicySettings';

// V0.2 "Kalibrace redakce": the "Redakční politika" section over the stateful policy mock (src/mocks/policy.ts).

afterEach(cleanup);

async function setup() {
  const f = policyApi();
  const r = render(<PolicySettings api={f.api} />);
  await screen.findByRole('heading', { name: 'Redakční politika' });
  return { ...f, ...r };
}
const card = (id: number) => screen.getByTestId(`proposal-${id}`);
const tab = (name: RegExp) => fireEvent.mouseDown(screen.getByRole('tab', { name }));

describe('Redakční politika', () => {
  it('shows the analysis bar and the open proposals with an exact diff; reading calls no mutation', async () => {
    const { api } = await setup();
    const analyze = screen.getByRole('button', { name: 'Analyzovat zpětnou vazbu (2)' }) as HTMLButtonElement;
    expect(analyze.disabled).toBe(false);
    expect(['proposal-5', 'proposal-3', 'proposal-2'].every((id) => screen.getByTestId(id))).toBe(true);
    const c2 = card(2);
    expect(within(c2).getByText('Redakční prompt · návrh #2')).toBeTruthy();
    expect(within(c2).getByText(/^Vychází z verze ze /).getAttribute('title')).toBe('editor.system.v5');
    expect(within(c2).getByText('Čeká na rozhodnutí')).toBeTruthy();
    const diff = within(c2).getByTestId('word-diff');
    expect([...diff.querySelectorAll('ins')].map((e) => e.textContent).join('')).toContain('sdělení s termínem akce');
    expect(within(c2).getByText('Akce z profilu se ve vydání neztratí.')).toBeTruthy();
    // the stale proposal is marked and offers the explicit rebase
    expect(within(card(3)).getByText('Zastaralý')).toBeTruthy();
    expect(within(card(3)).getByRole('button', { name: 'Převést na aktuální verzi' })).toBeTruthy();
    expect(within(card(2)).queryByRole('button', { name: 'Převést na aktuální verzi' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Aplikovat přijaté (1)' })).toBeTruthy();
    for (const k of ['analyzePolicy', 'acceptProposal', 'applyProposals', 'rejectProposal', 'editProposal', 'revertVersion'] as const) {
      expect(api[k]).not.toHaveBeenCalled();
    }
  });

  it('accept and unaccept; every action re-reads the overview', async () => {
    const { api } = await setup();
    const calls = api.policy.mock.calls.length;
    fireEvent.click(within(card(2)).getByRole('button', { name: 'Přijmout' }));
    await waitFor(() => expect(within(card(2)).getByRole('button', { name: 'Zrušit přijetí' })).toBeTruthy());
    expect(api.acceptProposal).toHaveBeenCalledWith(2);
    expect(api.policy.mock.calls.length).toBeGreaterThan(calls);
    expect(screen.getByRole('button', { name: 'Aplikovat přijaté (2)' })).toBeTruthy();
    fireEvent.click(within(card(2)).getByRole('button', { name: 'Zrušit přijetí' }));
    await waitFor(() => expect(within(card(2)).getByRole('button', { name: 'Přijmout' })).toBeTruthy());
    expect(api.unacceptProposal).toHaveBeenCalledWith(2);
  });

  it('edit: the textarea recomputes the diff live; saving stores the edited wording', async () => {
    const { api } = await setup();
    fireEvent.click(within(card(2)).getByRole('button', { name: 'Upravit' }));
    const area = within(card(2)).getByRole('textbox', { name: 'Navrhované znění' });
    const text = '- Newslettery rozděl na jednotlivá sdělení; pozvánky na akce z profilu ponech vždy.';
    fireEvent.change(area, { target: { value: text } });
    const preview = within(card(2)).getByRole('group', { name: 'Náhled změny' });
    expect([...preview.querySelectorAll('ins')].map((e) => e.textContent).join('')).toContain('pozvánky na akce z profilu ponech vždy');
    // unchanged against the original cannot be saved
    fireEvent.change(area, { target: { value: '- Newslettery rozděl na jednotlivá sdělení a vyber jen ta relevantní.' } });
    expect((within(card(2)).getByRole('button', { name: 'Uložit úpravu' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(area, { target: { value: text } });
    fireEvent.click(within(card(2)).getByRole('button', { name: 'Uložit úpravu' }));
    await waitFor(() => expect(within(card(2)).getByText(/Znění jste upravili/)).toBeTruthy());
    expect(api.editProposal).toHaveBeenCalledWith(2, text);
    expect(within(card(2)).queryByRole('textbox')).toBeNull();
  });

  it('reject with an optional reason moves the proposal among the decided ones', async () => {
    const { api } = await setup();
    fireEvent.click(within(card(5)).getByRole('button', { name: 'Zamítnout' }));
    fireEvent.change(within(card(5)).getByRole('textbox', { name: 'Důvod zamítnutí (nepovinný)' }), { target: { value: 'Slevy chci vidět.' } });
    fireEvent.click(within(card(5)).getByRole('button', { name: 'Zamítnout návrh' }));
    await waitFor(() => expect(api.rejectProposal).toHaveBeenCalledWith(5, 'Slevy chci vidět.'));
    await waitFor(() => expect(screen.getByText('Rozhodnuté návrhy (3)')).toBeTruthy());
    const c5 = card(5);
    expect(c5.closest('details')).not.toBeNull();
    expect(within(c5).getByText('Slevy chci vidět.')).toBeTruthy();
    expect(within(c5).queryByRole('button', { name: 'Přijmout' })).toBeNull();
  });

  it('apply: blocked while an accepted proposal is stale; a refused apply shows the problems at the cards and changes nothing; fixed, it creates new versions', async () => {
    const { api } = await setup();
    // An accepted stale proposal blocks the all-or-nothing apply: the button is disabled and says why.
    expect(screen.getByTestId('stale-accepted').textContent).toMatch(/Jeden přijatý návrh je zastaralý.*neaplikuje se nic/);
    expect((screen.getByRole('button', { name: 'Aplikovat přijaté (1)' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(card(3)).getByRole('button', { name: 'Převést na aktuální verzi' }));
    await waitFor(() => expect(within(card(3)).queryByText('Zastaralý')).toBeNull());
    expect(api.rebaseProposal).toHaveBeenCalledWith(3);
    expect(screen.queryByTestId('stale-accepted')).toBeNull();

    fireEvent.click(within(card(2)).getByRole('button', { name: 'Přijmout' }));
    await waitFor(() => expect(within(card(2)).getByRole('button', { name: 'Zrušit přijetí' })).toBeTruthy());
    fireEvent.click(within(card(5)).getByRole('button', { name: 'Přijmout' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Aplikovat přijaté (3)' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Aplikovat přijaté (3)' }));
    await waitFor(() => expect(api.applyProposals).toHaveBeenCalledWith([5, 3, 2]));
    expect(await screen.findByText('Nic se neaplikovalo. Problémy jsou vyznačené u návrhů.')).toBeTruthy();
    expect(within(card(2)).getByRole('alert', { name: 'Problémy při aplikaci' }).textContent).toBe('Konflikt s návrhem #5: oba mění stejný úsek textu.');
    expect(within(card(2)).getByText('Přijato')).toBeTruthy();                       // nothing changed

    fireEvent.click(within(card(5)).getByRole('button', { name: 'Zrušit přijetí' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Aplikovat přijaté (2)' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Aplikovat přijaté (2)' }));
    await waitFor(() => expect(screen.getByText(/Změny jsou aplikované\. Nové verze: profile-V6, editor\.system\.v6|Změny jsou aplikované\. Nové verze: editor\.system\.v6, profile-V6/)).toBeTruthy());
    expect(screen.queryByRole('alert', { name: 'Problémy při aplikaci' })).toBeNull();
    expect(screen.queryByTestId('proposal-3')?.closest('details')).not.toBeNull();     // applied → decided
  });

  it('documents: the active text, a line diff against the previous version and revert after a confirmation', async () => {
    const { api } = await setup();
    tab(/Dokumenty/);
    expect(await screen.findByText('Aktuální verze profile-V5')).toBeTruthy();
    expect(document.querySelector('.pol-current pre')?.textContent).toContain('hlavně knihovna, čtení a akce pro děti');
    const v4 = screen.getByTestId('version-4');
    expect(within(v4).getByText('schválené návrhy #1')).toBeTruthy();
    fireEvent.click(within(v4).getByRole('button', { name: 'Rozdíl oproti předchozí' }));
    const diff = await within(v4).findByTestId('line-diff');
    expect(diff.querySelector('.pol-line.del')?.textContent).toContain('hlavně knihovna a čtení.');
    expect(diff.querySelector('.pol-line.ins')?.textContent).toContain('akce pro děti');
    expect(api.policyVersion).toHaveBeenCalledWith(3);

    const v3 = screen.getByTestId('version-3');
    expect(within(v3).getByText('zmrazená (profile-V4.md)')).toBeTruthy();
    fireEvent.click(within(v3).getByRole('button', { name: 'Vrátit k této verzi' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Vrátit profil k verzi profile-V4?');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Zrušit' }));
    expect(api.revertVersion).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByTestId('version-3')).getByRole('button', { name: 'Vrátit k této verzi' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Vrátit k verzi profile-V4' }));
    await waitFor(() => expect(api.revertVersion).toHaveBeenCalledWith(3));
    expect(await screen.findByText(/Vznikla nová verze profile-V6/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText('Aktuální verze profile-V6')).toBeTruthy());
    expect(within(screen.getByTestId('version-5')).getByText('návrat k profile-V4')).toBeTruthy();
    // the prompt document switches the whole view
    fireEvent.click(screen.getByRole('button', { name: 'Redakční prompt' }));
    expect(screen.getByText('Aktuální verze editor.system.v5')).toBeTruthy();
  });

  it('feedback: filter by state with counts, verdicts, confirm "Bez změny" and reopen', async () => {
    const { api } = await setup();
    tab(/Zpětná vazba/);
    const group = await screen.findByRole('group', { name: 'Stav zpětné vazby' });
    expect(within(group).getByRole('button', { name: 'Neanalyzovaná (2)' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('feedback-19').textContent).toContain('Chybí');
    expect(screen.getByTestId('feedback-19').textContent).toContain('Zdroj: Zpravodaj: listopad');
    expect(screen.queryByTestId('feedback-14')).toBeNull();

    fireEvent.click(within(group).getByRole('button', { name: 'Analyzovaná (4)' }));
    const f14 = screen.getByTestId('feedback-14');
    expect(f14.textContent).toContain('Faktická chyba');
    expect(f14.textContent).toContain('Položka #377: Voda v Lipové nepoteče celý den');
    expect(f14.textContent).toContain('Bez změny');
    expect(screen.getByTestId('feedback-13').textContent).toContain('Změna profilu i promptu');
    fireEvent.click(within(f14).getByRole('button', { name: 'Potvrdit Bez změny' }));
    await waitFor(() => expect(api.confirmNoChange).toHaveBeenCalledWith(14));
    await waitFor(() => expect(within(group).getByRole('button', { name: 'Uzavřená (4)' })).toBeTruthy());
    expect(screen.queryByTestId('feedback-14')).toBeNull();

    fireEvent.click(within(screen.getByTestId('feedback-12')).getByRole('button', { name: 'Nesouhlasím – analyzovat znovu' }));
    await waitFor(() => expect(api.reopenFeedback).toHaveBeenCalledWith(12));
    await waitFor(() => expect(within(group).getByRole('button', { name: 'Neanalyzovaná (3)' })).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Analyzovat zpětnou vazbu (3)' })).toBeTruthy();
  });

  it('feedback references on a card switch to the feedback tab with the right filter', async () => {
    await setup();
    fireEvent.click(within(card(3)).getByRole('button', { name: '#11' }));
    expect(await screen.findByTestId('feedback-11')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Analyzovaná (4)' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('analyze: runs in the background, the button is disabled meanwhile; the finished run lists its results', async () => {
    const f = policyApi();
    const { rerender } = render(<PolicySettings api={f.api} version={0} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Analyzovat zpětnou vazbu (2)' }));
    await waitFor(() => expect(f.api.analyzePolicy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/Analýza #4 probíhá/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /Analyzovat zpětnou vazbu/ }) as HTMLButtonElement).disabled).toBe(true);
    act(() => f.mock.finishAnalysis());
    rerender(<PolicySettings api={f.api} version={1} />);                       // SSE policy_changed → App bumps the version
    await waitFor(() => expect(screen.getByRole('button', { name: 'Analyzovat zpětnou vazbu (0)' })).toBeTruthy());
    expect(screen.getByTestId('proposal-6').textContent).toContain('Zálohování včetně akcí k tématu');
    tab(/Analýzy/);
    const run = await screen.findByTestId('run-4');
    expect(run.textContent).toContain('Dokončena');
    expect(run.textContent).toContain('deepseek/deepseek-v3.2');
    expect(run.textContent).toContain('0,0228 USD');
    const failed = screen.getByTestId('run-2');
    expect(failed.textContent).toContain('Analýza selhala: výstup analytika neprošel kontrolou.');
    const ok = screen.getByTestId('run-3');
    expect(ok.textContent).toContain('Zahozené návrhy (1)');
    expect(ok.textContent).toContain('Původní text se v základní verzi nenachází právě jednou.');
  });

  it('errors are reported in Czech next to the action; a failed load says so', async () => {
    const f = policyApi();
    f.api.analyzePolicy.mockRejectedValueOnce(new ApiError(409, 'busy', 'busy'));
    render(<PolicySettings api={f.api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Analyzovat zpětnou vazbu (2)' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Analýza už probíhá.');
    cleanup();
    const g = policyApi();
    g.api.policy.mockRejectedValue(new Error('offline'));
    render(<PolicySettings api={g.api} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Redakční politiku se nepodařilo načíst');
  });

  it('proposal text is rendered as text only, never as HTML', async () => {
    const f = policyApi();
    const overview = f.mock.overview();
    overview.proposals[0] = { ...overview.proposals[0], title: '<img src=x onerror=alert(1)>', proposed: '<b>tučně</b>' };
    f.api.policy.mockResolvedValue(overview);
    const { container } = render(<PolicySettings api={f.api} />);
    expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(container.querySelector('.pol img, .pol b')).toBeNull();
  });
});
