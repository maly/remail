import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExplanationDto, ExplanationKind, ViewItem } from '../../../src/types.ts';
import { ApiError } from '@/api';
import { Item } from './Edition';
import { ExplainApiContext, type ExplainApi } from './Explain';

// V0.2 "Vysvětli": the editor's terms under the item text, explanations on a click, the reader's own question.

const item = (o: Partial<ViewItem> = {}): ViewItem => ({
  id: 'zajimave.0', section: 'zajimave', title: [{ t: 'text', v: 'Raycast přidal Browser Use pro AI agenta' }],
  summary: [{ t: 'text', v: 'Raycast přidal Browser Use: AI může otevírat stránky, klikat a vyplňovat formuláře.' }],
  detail: [], sources: [], links: [], terms: ['Raycast', 'Browser Use', 'AI agent'], ...o,
});

const dto = (kind: ExplanationKind, subject: string, o: Partial<ExplanationDto> = {}): ExplanationDto => ({
  id: 1, editionId: 8, itemId: 'zajimave.0', kind, subject, status: 'ok', error: null,
  answer: kind === 'term' ? `${subject} je spouštěč aplikací pro macOS.` : 'Spotlight je vestavěný, Raycast rozšiřitelný.',
  needsCurrentInfo: false, basis: 'model_knowledge', createdAt: 0, finishedAt: 0, ...o,
});

function fakeApi(over: Partial<ExplainApi> = {}): ExplainApi & { explain: ReturnType<typeof vi.fn>; explanations: ReturnType<typeof vi.fn> } {
  return {
    explanations: vi.fn(async () => []),
    explain: vi.fn(async (_e: number, _i: string, kind: ExplanationKind, subject: string) => dto(kind, subject)),
    ...over,
  } as never;
}

function show(api: ExplainApi, it: ViewItem = item(), o: { onResearch?(): void; editionId?: number | null } = {}) {
  return render(
    <ExplainApiContext.Provider value={api}>
      <Item item={it} editionId={o.editionId === null ? undefined : (o.editionId ?? 8)} onSource={() => {}} saved={false}
        onToggleSave={() => {}} research={o.onResearch ? { status: null, onOpen: o.onResearch } : undefined} />
    </ExplainApiContext.Provider>,
  );
}

afterEach(cleanup);

describe('Vysvětlit pojmy', () => {
  it('lists the terms quietly; nothing is requested while rendering', () => {
    const api = fakeApi();
    show(api);
    const group = screen.getByRole('group', { name: 'Vysvětlit pojmy' });
    expect(group.textContent).toContain('Vysvětlit pojmy:');
    for (const t of ['Raycast', 'Browser Use', 'AI agent']) expect(screen.getByRole('button', { name: t })).toBeTruthy();
    expect(api.explain).not.toHaveBeenCalled();
    expect(api.explanations).not.toHaveBeenCalled();
  });

  it('a click explains a term below the list, marked as model knowledge; closing and reopening does not call again', async () => {
    const api = fakeApi();
    show(api);
    fireEvent.click(screen.getByRole('button', { name: 'Raycast' }));
    const block = await screen.findByRole('region', { name: 'Vysvětlení: Raycast' });
    await waitFor(() => expect(block.textContent).toContain('Raycast je spouštěč aplikací pro macOS.'));
    expect(block.textContent).toContain('Odpověď ze znalostí modelu, bez webové rešerše.');
    expect(api.explain).toHaveBeenCalledWith(8, 'zajimave.0', 'term', 'Raycast');
    expect(screen.getByRole('button', { name: 'Raycast' }).getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Zavřít vysvětlení' }));
    expect(screen.queryByRole('region', { name: 'Vysvětlení: Raycast' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Raycast' }));
    expect(screen.getByRole('region', { name: 'Vysvětlení: Raycast' }).textContent).toContain('spouštěč');
    fireEvent.click(screen.getByRole('button', { name: 'Raycast' }));          // the term itself toggles too
    expect(screen.queryByRole('region', { name: 'Vysvětlení: Raycast' })).toBeNull();
    expect(api.explain).toHaveBeenCalledTimes(1);
  });

  it('own question, also for an item without terms (older editions); the answer may offer "Zjisti víc"', async () => {
    const onResearch = vi.fn();
    const api = fakeApi({ explain: vi.fn(async (_e: number, _i: string, kind: ExplanationKind, subject: string) => dto(kind, subject, { needsCurrentInfo: true })) });
    show(api, item({ terms: undefined }), { onResearch });
    expect(screen.queryByText('Vysvětlit pojmy:')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Zeptat se k položce…' }));
    await waitFor(() => expect(api.explanations).toHaveBeenCalledWith(8, 'zajimave.0'));
    const input = screen.getByRole('textbox', { name: 'Vlastní otázka k položce' });
    fireEvent.change(input, { target: { value: 'Jaký je rozdíl mezi Raycastem a Spotlightem?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Zeptat se' }));
    const block = await screen.findByRole('region', { name: 'Odpověď: Jaký je rozdíl mezi Raycastem a Spotlightem?' });
    await waitFor(() => expect(block.textContent).toContain('Spotlight je vestavěný'));
    expect(api.explain).toHaveBeenCalledWith(8, 'zajimave.0', 'question', 'Jaký je rozdíl mezi Raycastem a Spotlightem?');
    expect(block.textContent).toContain('aktuálních informacích');
    fireEvent.click(within(block).getByRole('button', { name: 'Zjisti víc' }));
    expect(onResearch).toHaveBeenCalledTimes(1);
  });

  it('earlier questions are listed and reopen without a call', async () => {
    const api = fakeApi({ explanations: vi.fn(async () => [dto('question', 'Je to zdarma?', { answer: 'Základní verze je zdarma.' })]) });
    show(api);
    fireEvent.click(screen.getByRole('button', { name: 'Zeptat se…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Je to zdarma?' }));
    expect(screen.getByRole('region', { name: 'Odpověď: Je to zdarma?' }).textContent).toContain('Základní verze je zdarma.');
    expect(api.explain).not.toHaveBeenCalled();
  });

  it('a failed explanation says why and can be retried; a refused request is explained', async () => {
    const explain = vi.fn()
      .mockResolvedValueOnce(dto('term', 'AI agent', { status: 'failed', error: 'budget_exhausted', answer: null }))
      .mockResolvedValueOnce(dto('term', 'AI agent'))
      .mockRejectedValueOnce(new ApiError(409, 'busy', 'busy'));
    show(fakeApi({ explain }));
    fireEvent.click(screen.getByRole('button', { name: 'AI agent' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Denní rozpočet modelových volání je vyčerpaný.');
    fireEvent.click(screen.getByRole('button', { name: 'Zkusit znovu' }));
    await waitFor(() => expect(screen.getByRole('region', { name: 'Vysvětlení: AI agent' }).textContent).toContain('AI agent je spouštěč'));
    fireEvent.click(screen.getByRole('button', { name: 'Browser Use' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Právě se generují jiná vysvětlení');
  });

  it('the answer is rendered as text only, never as HTML', async () => {
    const api = fakeApi({ explain: vi.fn(async () => dto('term', 'Raycast', { answer: '<img src=x onerror=alert(1)> <b>tučně</b>' })) });
    const { container } = show(api);
    fireEvent.click(screen.getByRole('button', { name: 'Raycast' }));
    await screen.findByText('<img src=x onerror=alert(1)> <b>tučně</b>');
    expect(container.querySelector('.explain img, .explain b')).toBeNull();
  });

  it('without an edition scope or API there is no section', () => {
    show(fakeApi(), item(), { editionId: null });
    expect(screen.queryByTestId('explain')).toBeNull();
    cleanup();
    render(<Item item={item()} editionId={8} onSource={() => {}} saved={false} onToggleSave={() => {}} />);
    expect(screen.queryByTestId('explain')).toBeNull();
  });
});
