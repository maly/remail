import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMessageDto, DoneMessageDto, DoneStateDto, IncomingItemDto, EditionView, FeedbackInput, LinkResolveDto, ResearchDto, SavedItemDto, UnsubscribeOptionDto } from '../../src/types.ts';
import { App } from './App';
import { ApiError, type Api, type EventSourceLike } from './api';
import * as fx from './mocks/fixtures';
import { policyApi } from './mocks/policyApi';

const H = 3600_000;
const NOW = Date.now();

class FakeEventSource implements EventSourceLike {
  static last: FakeEventSource | null = null;
  onopen: ((ev: Event) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
  closed = false;
  constructor() { FakeEventSource.last = this; }
  addEventListener(t: string, fn: (ev: MessageEvent) => void) { this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn]); }
  close() { this.closed = true; }
  emit(type: string, data: unknown) { for (const fn of this.listeners.get(type) ?? []) fn(new MessageEvent(type, { data: JSON.stringify(data) })); }
}

function fakeApi(views: EditionView[]) {
  const byId = new Map(views.map((v) => [v.buildId, v]));
  const feedback: FeedbackInput[] = [];
  const api = {
    status: vi.fn(async () => fx.status(NOW, { pending: 3, activeBuild: null, bootstrap: 'resolved' })),
    editions: vi.fn(async () => [...byId.values()].map(fx.listItem).sort((a, b) => b.publishedAt - a.publishedAt)),
    edition: vi.fn(async (id: number) => { const v = byId.get(id); if (!v) throw new ApiError(410, 'expired', 'expired'); return v; }),
    sources: vi.fn(async (id: number) => fx.sourceRows(byId.get(id)!)),
    source: vi.fn(async (id: number, ref: string) => fx.sourceDetail(byId.get(id)!, ref)!),
    triggerEdition: vi.fn(async () => ({ buildId: 99 })),
    syncNow: vi.fn(async () => fx.status(NOW, { pending: 7, activeBuild: null, bootstrap: 'resolved' })),
    authMessages: vi.fn(async (): Promise<AuthMessageDto[]> => authList.filter((m) => !doneMsgs.has(`${m.account}/${m.gmailId}`))),
    authDetail: vi.fn(),
    feedback: vi.fn(async (i: FeedbackInput) => { feedback.push(i); return { id: feedback.length }; }),
    feedbackList: vi.fn(async () => []),
    bootstrap: vi.fn(async () => fx.bootstrap('resolved')),
    bootstrapScan: vi.fn(),
    bootstrapBoundary: vi.fn(),
    // Uloženo na později: server-side collection, newest save first; content survives the edition (copied from the view here).
    saved: vi.fn(async () => [...saved]),
    save: vi.fn(async (editionId: number, itemId: string) => {
      const have = saved.find((x) => x.editionId === editionId && x.itemId === itemId);
      if (have) return have;
      const v = byId.get(editionId)!;
      const dto: SavedItemDto = { editionId, itemId, savedAt: Date.now(), edition: { publishedAt: v.publishedAt, label: v.label, trigger: v.trigger },
        item: v.sections.flatMap((s) => s.items).find((i) => i.id === itemId)! };
      saved.unshift(dto);
      return dto;
    }),
    unsave: vi.fn(async (editionId: number, itemId: string, research?: 'delete') => {
      const i = saved.findIndex((x) => x.editionId === editionId && x.itemId === itemId);
      if (i >= 0) saved.splice(i, 1);
      if (research === 'delete') researches.delete(`${editionId}/${itemId}`);
      return { removed: i >= 0 };
    }),
    savedSource: vi.fn(async (editionId: number, _itemId: string, ref: string) => fx.sourceDetail(savedViews.get(editionId)!, ref)!),
    resolveLink: vi.fn(async (_editionId: number, _ref: string, _itemId: string) =>
      ({ ok: false as const, reason: 'unavailable' as const, gmailUrl: null })),
    // Odhlášení newsletteru: no offer unless a test sets one.
    unsubscribeOptions: vi.fn(async (_editionId: number, _itemId: string): Promise<UnsubscribeOptionDto[]> => []),
    resolveUnsubscribe: vi.fn(async (_editionId: number, _itemId: string, _ref: string): Promise<LinkResolveDto> =>
      ({ ok: false, reason: 'unavailable', gmailUrl: null })),
    // Zjisti víc: start saves the item and returns a running research; tests finish it by replacing the stored DTO.
    researchList: vi.fn(async () => [...researches.values()].map((r) => ({ editionId: r.editionId, itemId: r.itemId, status: r.status,
      turns: r.turns.length, updatedAt: NOW }))),
    research: vi.fn(async (editionId: number, itemId: string) => {
      const r = researches.get(`${editionId}/${itemId}`);
      if (!r) throw new ApiError(404, 'no research', 'not_found');
      return r;
    }),
    startResearch: vi.fn(async (editionId: number, itemId: string) => {
      const key = `${editionId}/${itemId}`;
      if (!researches.has(key)) {
        await api.save(editionId, itemId);
        researches.set(key, fx.research(editionId, itemId, 'Položka', NOW, 'running'));
      }
      return researches.get(key)!;
    }),
    askResearch: vi.fn(async (editionId: number, itemId: string, question: string, source: 'suggested' | 'custom') => {
      const key = `${editionId}/${itemId}`;
      const r = researches.get(key)!;
      const prev = r.turns.filter((t) => t.kind === 'followup').map((t) => ({ question: t.question!, source: t.questionSource! }));
      const next = fx.research(editionId, itemId, r.title, NOW, 'ok', [...prev, { question, source, status: 'running' }]);
      researches.set(key, next);
      return next;
    }),
    cancelResearch: vi.fn(async (editionId: number, itemId: string) => researches.get(`${editionId}/${itemId}`)!),
    retryResearch: vi.fn(async (editionId: number, itemId: string) => {
      const next = fx.research(editionId, itemId, 'Položka', NOW, 'running');
      researches.set(`${editionId}/${itemId}`, next);
      return next;
    }),
    // Vysvětli: nothing stored; an explanation is answered at once (the component test covers the interaction).
    explanations: vi.fn(async () => []),
    explain: vi.fn(async (editionId: number, itemId: string, kind: 'term' | 'question', subject: string) =>
      fx.explanation(editionId, itemId, kind, subject, NOW)),
    // Vyřízeno: items in `doneFails` end partial (one source with a read-only grant), others are handled at once.
    doneList: vi.fn(async (editionId: number) => [...dones.values()].filter((d) => d.editionId === editionId)),
    markDone: vi.fn(async (editionId: number, itemId: string) => {
      const partial = doneFails.has(itemId);
      const dto: DoneStateDto = { editionId, itemId, status: partial ? 'partial' : 'done', createdAt: NOW, updatedAt: NOW,
        sources: [{ ref: '#1', account: 'a@example.cz', gmailId: 'g1', archive: partial ? 'failed' : 'removed', restore: null,
          error: partial ? 'gmail.modify not granted' : null, errorCode: partial ? 'insufficient_scope' : null }] };
      dones.set(`${editionId}/${itemId}`, dto);
      return dto;
    }),
    undoDone: vi.fn(async (editionId: number, itemId: string) => {
      const dto = dones.get(`${editionId}/${itemId}`)!;
      dones.delete(`${editionId}/${itemId}`);
      return { ...dto, status: 'undone' as const };
    }),
    // Příchozí pošta: the inbox list without handled messages; handling one message (`msgFails` ends partial).
    incoming: vi.fn(async () => {
      const items = inbox.filter((m) => !doneMsgs.has(`${m.account}/${m.gmailId}`));
      return { total: items.length, items };
    }),
    doneMessages: vi.fn(async () => [...doneMsgs.values()]),
    markMessage: vi.fn(async (account: string, gmailId: string) => {
      const m = [...inbox, ...authList].find((x) => x.account === account && x.gmailId === gmailId)!;
      const partial = msgFails.has(gmailId);
      const dto: DoneMessageDto = { account, gmailId, receivedAt: m.receivedAt, from: m.from, subject: m.subject,
        auth: (m as Partial<IncomingItemDto>).auth ?? true, status: partial ? 'partial' : 'done', createdAt: NOW, updatedAt: NOW,
        archive: partial ? 'failed' : 'removed', restore: null, error: partial ? 'gmail.modify not granted' : null,
        errorCode: partial ? 'insufficient_scope' : null };
      doneMsgs.set(`${account}/${gmailId}`, dto);
      const { from: _f, subject: _s, receivedAt: _r, auth: _a, ...state } = dto;
      return state;
    }),
    undoMessage: vi.fn(async (account: string, gmailId: string) => {
      const dto = doneMsgs.get(`${account}/${gmailId}`)!;
      doneMsgs.delete(`${account}/${gmailId}`);
      const { from: _f, subject: _s, receivedAt: _r, auth: _a, ...state } = dto;
      return { ...state, status: 'undone' as const, restore: 'restored' as const };
    }),
    // Kalibrace redakce: the stateful policy mock (PolicySettings.test.tsx covers the interaction).
    ...policyApi().api,
  } satisfies Record<keyof Api, unknown>;
  return { api: api as unknown as Api & typeof api, byId, feedback, saved };
}
const saved: SavedItemDto[] = [];
const savedViews = new Map<number, EditionView>();
const researches = new Map<string, ResearchDto>();
const dones = new Map<string, DoneStateDto>();
const doneFails = new Set<string>();
const inbox: IncomingItemDto[] = [];
const authList: AuthMessageDto[] = [];
const doneMsgs = new Map<string, DoneMessageDto>();
const msgFails = new Set<string>();

const older = fx.buildView(3, NOW - 26 * H, 'ranní', 'scheduled', 'full');
const newest = fx.buildView(4, NOW - 2 * H, 'odpolední', 'scheduled', 'sparse');

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  saved.length = 0;
  savedViews.clear();
  researches.clear();
  dones.clear();
  doneFails.clear();
  inbox.length = 0;
  authList.length = 0;
  doneMsgs.clear();
  msgFails.clear();
  for (const v of [older, newest]) savedViews.set(v.buildId, v);
});
afterEach(() => cleanup());

async function setup(views = [older, newest]) {
  const f = fakeApi(views);
  render(<App api={f.api} eventSource={() => new FakeEventSource()} />);
  await screen.findAllByRole('article');
  return f;
}

const toggleOf2 = (itemId: string) =>
  within(document.querySelector(`[data-item="${itemId}"]`) as HTMLElement).getByRole('button', { name: 'Uložit na později' });

describe('App', () => {
  it('shows the newest edition with four sections in the fixed order; empty section says "Nic."', async () => {
    await setup();
    const sections = [...document.querySelectorAll('section.sec')].map((s) => s.getAttribute('data-section'));
    expect(sections).toEqual(['stalo_se', 'potrebuje', 'zajimave', 'dalsi']);
    const potrebuje = document.querySelector('section[data-section="potrebuje"]') as HTMLElement;
    expect(within(potrebuje).getByText('Nic.')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('odpolední vydání');
  });

  it('renders only http(s) links as <a>; null / javascript: targets stay text', async () => {
    await setup();
    const anchors = [...document.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '');
    // the only non-http(s) anchors are the app's own navigation (#/nastaveni) and the OAuth start
    expect(anchors.every((h) => /^https?:\/\//.test(h) || h === '/auth/google' || h === '#/nastaveni')).toBe(true);
    expect(screen.getAllByText(/– odkaz jen v originálu/).length).toBeGreaterThan(0);
    const a = screen.getByText('Program').closest('a')!;
    expect(a.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(a.getAttribute('referrerpolicy')).toBe('no-referrer');
  });

  it('navigates chronologically between editions', async () => {
    const f = await setup();
    fireEvent.click(screen.getByRole('button', { name: '← Starší' }));
    await waitFor(() => expect(f.api.edition).toHaveBeenLastCalledWith(3));
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('ranní vydání'));
    expect((screen.getByRole('button', { name: '← Starší' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('ad hoc: 202 → info, 409 busy → explanation, no regeneration of the same edition', async () => {
    const f = await setup();
    fireEvent.click(screen.getByRole('button', { name: 'Vydat teď' }));
    expect((await screen.findByTestId('adhoc-msg')).textContent).toMatch(/sestavuje/);
    f.api.triggerEdition.mockRejectedValueOnce(new ApiError(409, 'busy', 'busy'));
    fireEvent.click(screen.getByRole('button', { name: 'Vydat teď' }));
    await waitFor(() => expect(screen.getByTestId('adhoc-msg').textContent).toMatch(/už probíhá/));
    expect(screen.queryByRole('button', { name: /znovu vygenerovat|přegenerovat/i })).toBeNull();
  });

  it('sync now: shows progress, then the fresh status; a failed request is reported', async () => {
    const f = await setup();
    let finish: () => void = () => {};
    f.api.syncNow.mockImplementationOnce(() => new Promise((r) => { finish = () => r(fx.status(NOW, { pending: 7, activeBuild: null, bootstrap: 'resolved' })); }));
    fireEvent.click(screen.getByRole('button', { name: 'Synchronizovat teď' }));
    expect((await screen.findByRole('button', { name: 'Synchronizuji…' }) as HTMLButtonElement).disabled).toBe(true);
    finish();
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toMatch(/^7 /));
    expect(screen.getByRole('button', { name: 'Synchronizovat teď' })).toBeTruthy();
    f.api.syncNow.mockRejectedValueOnce(new ApiError(503, 'nedostupné', null));
    fireEvent.click(screen.getByRole('button', { name: 'Synchronizovat teď' }));
    expect((await screen.findByTestId('sync-msg')).textContent).toMatch(/Synchronizace selhala/);
  });

  it('last failure: shows the automatic retry time, otherwise that the mail waits for the next edition', async () => {
    const f = await setup();
    const failure = { buildId: 7, reason: 'policy_denied' as const, at: NOW - 60_000, retryAt: NOW + 14 * 60_000 };
    f.api.syncNow.mockResolvedValueOnce(fx.status(NOW, { pending: 3, activeBuild: null, bootstrap: 'resolved', lastFailure: failure }));
    fireEvent.click(screen.getByRole('button', { name: 'Synchronizovat teď' }));
    expect((await screen.findByTestId('last-failure')).textContent).toMatch(/Další pokus v \d{1,2}:\d{2}, zprávy čekají/);
    f.api.syncNow.mockResolvedValueOnce(fx.status(NOW, { pending: 3, activeBuild: null, bootstrap: 'resolved',
      lastFailure: { ...failure, retryAt: null } }));
    fireEvent.click(screen.getByRole('button', { name: 'Synchronizovat teď' }));
    await waitFor(() => expect(screen.getByTestId('last-failure').textContent).toMatch(/Zprávy zůstaly pro další vydání/));
  });

  it('item feedback posts type + itemId with optional comment', async () => {
    const f = await setup();
    const item = document.querySelector('[data-item="stalo_se.0"]') as HTMLElement;
    fireEvent.click(within(item).getByRole('button', { name: 'Faktická chyba' }));
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Datum nesedí' } });
    fireEvent.click(screen.getByRole('button', { name: 'Odeslat' }));
    await waitFor(() => expect(f.feedback).toEqual([{ editionId: 4, type: 'factual_error', itemId: 'stalo_se.0', comment: 'Datum nesedí' }]));
    await waitFor(() => expect(within(item).getByRole('button', { name: 'Faktická chyba' }).getAttribute('aria-pressed')).toBe('true'));
  });

  it('a healthy engine is one quiet line (accounts and budget on demand); a problem brings the full bar back', async () => {
    const f = fakeApi([older, newest]);
    const base = fx.status(NOW, { pending: 3, activeBuild: null, bootstrap: 'resolved' });
    f.api.status.mockResolvedValue({ ...base, unavailable: 0,
      accounts: base.accounts.map((a) => ({ ...a, status: 'ok' as const, lastOkAt: NOW - 60_000, error: null })) });
    render(<App api={f.api} eventSource={() => new FakeEventSource()} />);
    await screen.findAllByRole('article');
    const bar = await screen.findByTestId('livebar');
    expect(bar.dataset.quiet).toBe('true');
    expect(bar.textContent).toMatch(/3 schránky v pořádku/);
    expect(within(bar).getByRole('button', { name: 'Vydat teď' })).toBeTruthy();
    act(() => FakeEventSource.last!.emit('status', base));             // one account needs re-authorization
    await waitFor(() => expect(screen.getByTestId('livebar').dataset.quiet).toBeUndefined());
    expect(screen.getByTestId('livebar').textContent).toMatch(/vypršela autorizace/);
  });

  it('on a phone the healthy line keeps "Synchronizovat teď" and "Vydat teď" behind its disclosure', async () => {
    const mm = vi.fn((q: string) => ({ matches: q === '(max-width: 640px)', media: q, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.stubGlobal('matchMedia', mm);
    try {
      const f = fakeApi([older, newest]);
      const base = fx.status(NOW, { pending: 3, activeBuild: null, bootstrap: 'resolved' });
      f.api.status.mockResolvedValue({ ...base, unavailable: 0,
        accounts: base.accounts.map((a) => ({ ...a, status: 'ok' as const, lastOkAt: NOW - 60_000, error: null })) });
      render(<App api={f.api} eventSource={() => new FakeEventSource()} />);
      const bar = await screen.findByTestId('livebar');
      await waitFor(() => expect(bar.dataset.quiet).toBe('true'));
      const more = bar.querySelector('details.live-more') as HTMLDetailsElement;
      expect(more.querySelector('summary')!.textContent).toMatch(/v pořádku · synchronizace a vydání/);
      expect(within(more).getByRole('button', { name: 'Vydat teď' })).toBeTruthy();
      expect(within(bar).getAllByRole('button', { name: 'Vydat teď' })).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('authentication messages of 24 h are all cards (nothing folds), each with its age and "Vyřízeno"', async () => {
    const msg = fx.authMessages(NOW)[0];
    authList.push({ ...msg, gmailId: 'fresh', receivedAt: NOW - 2 * 60_000 }, { ...msg, gmailId: 'old', subject: 'Starší kód', receivedAt: NOW - 2 * H });
    render(<App api={fakeApi([older, newest]).api} eventSource={() => new FakeEventSource()} />);
    const sec = await screen.findByRole('region', { name: 'Přihlašovací a ověřovací zprávy' });
    await waitFor(() => expect(sec.textContent).toMatch(/před 2 min/));
    expect(sec.querySelector('details')).toBeNull();
    expect(sec.querySelectorAll('.auth-card')).toHaveLength(2);
    expect(sec.textContent).toMatch(/Starší kód/);
    expect(sec.textContent).toMatch(/před 2 h/);
    expect(within(sec).getAllByRole('button', { name: 'Vyřízeno' })).toHaveLength(2);
  });

  it('"Vyřízeno" on an authentication message hides it; the panel lists it under "Vyřízeno (1)" with "Zrušit vyřízení"', async () => {
    authList.push({ ...fx.authMessages(NOW)[0], gmailId: 'otp' });
    const f = fakeApi([older, newest]);
    render(<App api={f.api} eventSource={() => new FakeEventSource()} />);
    const sec = await screen.findByRole('region', { name: 'Přihlašovací a ověřovací zprávy' });
    fireEvent.click(await within(sec).findByRole('button', { name: 'Vyřízeno' }));
    await waitFor(() => expect(f.api.markMessage).toHaveBeenCalledWith(authList[0].account, 'otp'));
    await waitFor(() => expect(sec.querySelectorAll('.auth-card')).toHaveLength(0));
    await waitFor(() => expect(sec.textContent).toMatch(/Vyřízeno \(1\)/));
    fireEvent.click(within(sec).getByRole('button', { name: 'Zrušit vyřízení' }));
    await waitFor(() => expect(f.api.undoMessage).toHaveBeenCalledWith(authList[0].account, 'otp'));
    await waitFor(() => expect(sec.querySelectorAll('.auth-card')).toHaveLength(1));
  });

  describe('Příchozí', () => {
    const openIncoming = () => fireEvent.mouseDown(screen.getByRole('tab', { name: /Příchozí/ }));

    it('the tab shows the count, rows with subject, sender · account · age, a "kód" badge; empty state', async () => {
      inbox.push(...fx.incoming(NOW));
      await setup();
      await waitFor(() => expect(screen.getByRole('tab', { name: /Příchozí/ }).textContent).toBe('Příchozí (2)'));
      openIncoming();
      const list = await screen.findByRole('region', { name: 'Příchozí pošta' });
      const rows = within(list).getAllByRole('listitem');
      expect(rows).toHaveLength(2);
      expect(rows[0].textContent).toMatch(/Objednávka č\. 4471 odeslána/);
      expect(rows[0].textContent).toMatch(/Obchod Příklad.*před 4 min/);
      expect(rows[1].textContent).toMatch(/kód/);
      expect(rows[1].textContent).not.toMatch(/482/);
    });

    it('empty: "Vše zpracováno – nic nového od posledního vydání."', async () => {
      await setup();
      openIncoming();
      expect((await screen.findByRole('region', { name: 'Příchozí pošta' })).textContent)
        .toMatch(/Vše zpracováno – nic nového od posledního vydání\./);
    });

    it('"Vyřízeno" removes the row; "Vyřízeno (1)" offers "Zrušit vyřízení", which brings it back', async () => {
      inbox.push(...fx.incoming(NOW));
      const f = await setup();
      openIncoming();
      const list = await screen.findByRole('region', { name: 'Příchozí pošta' });
      const first = (await within(list).findAllByRole('listitem'))[0];
      fireEvent.click(within(first).getByRole('button', { name: 'Vyřízeno' }));
      await waitFor(() => expect(f.api.markMessage).toHaveBeenCalledWith(inbox[0].account, 'in0001'));
      await waitFor(() => expect(within(list).queryByText('Objednávka č. 4471 odeslána')).toBeNull());
      const doneSec = await screen.findByRole('region', { name: 'Vyřízené zprávy' });
      expect(doneSec.textContent).toMatch(/Vyřízeno \(1\)/);
      expect(doneSec.textContent).toMatch(/Objednávka č\. 4471 odeslána/);
      fireEvent.click(within(doneSec).getByRole('button', { name: 'Zrušit vyřízení' }));
      await waitFor(() => expect(f.api.undoMessage).toHaveBeenCalledWith(inbox[0].account, 'in0001'));
      await waitFor(() => expect(within(list).getByText('Objednávka č. 4471 odeslána')).toBeTruthy());
    });

    it('after "Vyřízeno" a short confirmation offers "Vrátit" right away', async () => {
      inbox.push(...fx.incoming(NOW));
      const f = await setup();
      openIncoming();
      const list = await screen.findByRole('region', { name: 'Příchozí pošta' });
      fireEvent.click(within((await within(list).findAllByRole('listitem'))[0]).getByRole('button', { name: 'Vyřízeno' }));
      const toast = (await screen.findByText(/Vyřízeno: Objednávka č\. 4471 odeslána/)).closest('.toast') as HTMLElement;
      expect(toast.getAttribute('role')).toBe('status');
      fireEvent.click(within(toast).getByRole('button', { name: 'Vrátit' }));
      await waitFor(() => expect(f.api.undoMessage).toHaveBeenCalledWith(inbox[0].account, 'in0001'));
      await waitFor(() => expect(screen.queryByText(/Vyřízeno: Objednávka/)).toBeNull());
    });

    it('a partial handling shows the error and "Dokončit"', async () => {
      inbox.push(...fx.incoming(NOW));
      msgFails.add('in0001');
      await setup();
      openIncoming();
      const list = await screen.findByRole('region', { name: 'Příchozí pošta' });
      fireEvent.click(within((await within(list).findAllByRole('listitem'))[0]).getByRole('button', { name: 'Vyřízeno' }));
      const doneSec = await screen.findByRole('region', { name: 'Vyřízené zprávy' });
      await waitFor(() => expect(doneSec.textContent).toMatch(/oprávnění měnit štítky/));
      expect(within(doneSec).getByRole('button', { name: 'Dokončit' })).toBeTruthy();
    });

    it('re-reads the list when status.incomingRev changes, not on other status changes', async () => {
      const f = await setup();
      const es = FakeEventSource.last!;
      await waitFor(() => expect(f.api.incoming).toHaveBeenCalled());
      const n = f.api.incoming.mock.calls.length;
      const st = fx.status(NOW, { pending: 3, activeBuild: null, bootstrap: 'resolved' });
      act(() => es.emit('status', { ...st, pending: 4 }));
      await new Promise((r) => setTimeout(r, 20));
      expect(f.api.incoming.mock.calls.length).toBe(n);
      inbox.push(...fx.incoming(NOW));
      act(() => es.emit('status', { ...st, incomingRev: '2' }));
      await waitFor(() => expect(f.api.incoming.mock.calls.length).toBe(n + 1));
      await waitFor(() => expect(screen.getByRole('tab', { name: /Příchozí/ }).textContent).toBe('Příchozí (2)'));
    });
  });

  it('closing a dialog or the source panel returns focus to the control that opened it', async () => {
    await setup();
    const item = document.querySelector('[data-item="stalo_se.0"]') as HTMLElement;
    const fb = within(item).getByRole('button', { name: 'Faktická chyba' });
    fb.focus();
    fireEvent.click(fb);
    await screen.findByRole('dialog');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(fb));
    const chip = within(item).getAllByRole('button', { name: /^#\d/ })[0];
    chip.focus();
    fireEvent.click(chip);
    await screen.findByRole('dialog');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(chip));
  });

  it('"Nadhodnoceno" offers unsubscribing from the newsletters of the item; it opens the verified target, independent of submitting', async () => {
    const f = await setup();
    f.api.unsubscribeOptions.mockResolvedValue([
      { ref: '#1', from: 'Alfa Novinky <news@alfa.example>', source: 'header' },
      { ref: '#2', from: 'info@beta.example', source: 'html' },
    ]);
    f.api.resolveUnsubscribe.mockResolvedValue({ ok: true, href: 'https://alfa.example/u?t=1' });
    const opened: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { opened.push(this.href); });
    try {
      // Nothing in the edition itself, and nothing asked before a dialog is opened.
      expect(screen.queryByRole('button', { name: /Odhlásit mě/ })).toBeNull();
      expect(f.api.unsubscribeOptions).not.toHaveBeenCalled();
      const item = document.querySelector('[data-item="stalo_se.0"]') as HTMLElement;
      fireEvent.click(within(item).getByRole('button', { name: 'Nadhodnoceno' }));
      const alfa = await screen.findByRole('button', { name: 'Odhlásit mě z newsletteru Alfa Novinky' });
      expect(screen.getByRole('button', { name: 'Odhlásit mě z newsletteru info@beta.example' })).toBeTruthy();
      expect(f.api.unsubscribeOptions).toHaveBeenCalledWith(4, 'stalo_se.0');
      expect(f.api.resolveUnsubscribe).not.toHaveBeenCalled();             // never resolved or checked in advance
      fireEvent.click(alfa);
      await waitFor(() => expect(opened).toEqual(['https://alfa.example/u?t=1']));
      expect(f.api.resolveUnsubscribe).toHaveBeenCalledWith(4, 'stalo_se.0', '#1');
      expect(await screen.findByText(/odhlášení dokončete tam/)).toBeTruthy();
      expect(f.feedback).toEqual([]);                                       // no feedback was sent by it
    } finally {
      click.mockRestore();
    }
  });

  it('one newsletter: "Odhlásit mě z tohoto newsletteru"; other feedback types never offer it', async () => {
    const f = await setup();
    f.api.unsubscribeOptions.mockResolvedValue([{ ref: '#1', from: '"Alfa Novinky" <news@alfa.example>', source: 'header' }]);
    const item = document.querySelector('[data-item="stalo_se.0"]') as HTMLElement;
    fireEvent.click(within(item).getByRole('button', { name: 'Faktická chyba' }));
    await screen.findByRole('button', { name: 'Odeslat' });
    expect(screen.queryByRole('button', { name: /Odhlásit mě/ })).toBeNull();
    expect(f.api.unsubscribeOptions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Zrušit' }));
    fireEvent.click(within(item).getByRole('button', { name: 'Nadhodnoceno' }));
    expect(await screen.findByRole('button', { name: 'Odhlásit mě z tohoto newsletteru' })).toBeTruthy();
    expect(screen.getByText('Newsletter: Alfa Novinky')).toBeTruthy();
    f.api.resolveUnsubscribe.mockResolvedValue({ ok: false, reason: 'mismatch', gmailUrl: 'https://mail.google.com/mail/#all/x' });
    fireEvent.click(screen.getByRole('button', { name: 'Odhlásit mě z tohoto newsletteru' }));
    expect(await screen.findByText(/nepodařilo ověřit v originálu/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Otevřít e-mail v Gmailu' }).getAttribute('href')).toBe('https://mail.google.com/mail/#all/x');
  });

  it('item footer shows "Položka #n" next to the sources; a click copies it to the clipboard', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await setup();
    const item = document.querySelector('[data-item="stalo_se.0"]') as HTMLElement;
    const id = within(item).getByRole('button', { name: /Položka #401/ });
    expect(id.closest('.row')).not.toBeNull();             // in the footer row with the sources
    fireEvent.click(id);
    expect(writeText).toHaveBeenCalledWith('Položka #401');
    await waitFor(() => expect(within(item).getByRole('button', { name: /Položka #401/ }).textContent).toBe('Zkopírováno'));
  });

  it('an item without a number (not numbered yet) shows no identifier', async () => {
    const plain = { ...newest, sections: newest.sections.map((s) => ({ ...s, items: s.items.map(({ no: _no, ...it }) => it) })) };
    await setup([older, plain]);
    expect(screen.queryByRole('button', { name: /Položka #/ })).toBeNull();
  });

  it('"Chybí" on a source message posts type missing + sourceRef (unused messages are listed)', async () => {
    const f = await setup();
    fireEvent.mouseDown(screen.getByRole('tab', { name: /Všechny zprávy/ }));
    const row = (await screen.findByText('Black Friday: až 50 % dolů')).closest('tr') as HTMLElement;
    expect(within(row).getByText('nepoužito')).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: 'Chybí něco?' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Odeslat' }));
    await waitFor(() => expect(f.feedback).toEqual([{ editionId: 4, type: 'missing', sourceRef: '#8' }]));
  });

  it('SSE: edition_published moves a following reader to the new edition; reconnect resyncs over REST', async () => {
    const f = await setup();
    const es = FakeEventSource.last!;
    const fresh = fx.buildView(5, NOW, 'mimořádné', 'adhoc', 'full');
    f.byId.set(5, fresh);
    act(() => es.emit('edition_published', { id: 5, publishedAt: NOW }));
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('mimořádné vydání'));

    const before = f.api.status.mock.calls.length;
    act(() => { es.onerror?.(new Event('error')); });
    act(() => { es.onopen?.(new Event('open')); });
    await waitFor(() => expect(f.api.status.mock.calls.length).toBeGreaterThan(before));
  });

  it('SSE: edition_published while a feedback dialog is open keeps the feedback on its edition and defers the switch', async () => {
    const f = await setup();
    const es = FakeEventSource.last!;
    const item = document.querySelector('[data-item="stalo_se.0"]') as HTMLElement;
    fireEvent.click(within(item).getByRole('button', { name: 'Faktická chyba' }));
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Datum nesedí' } });
    // Edition 5 reuses the same item ids (numbering restarts per edition).
    f.byId.set(5, fx.buildView(5, NOW, 'mimořádné', 'adhoc', 'full'));
    act(() => es.emit('edition_published', { id: 5, publishedAt: NOW }));
    await waitFor(() => expect(f.api.editions.mock.calls.length).toBeGreaterThan(1));
    await act(async () => { await Promise.resolve(); });
    expect(f.api.edition).not.toHaveBeenCalledWith(5);
    expect(screen.getByRole('heading', { level: 1, hidden: true }).textContent).toContain('odpolední vydání');
    fireEvent.click(screen.getByRole('button', { name: 'Odeslat' }));
    await waitFor(() => expect(f.feedback).toEqual([{ editionId: 4, type: 'factual_error', itemId: 'stalo_se.0', comment: 'Datum nesedí' }]));
    // Once the dialog is closed the deferred switch to the new edition happens.
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('mimořádné vydání'));
  });

  describe('Uloženo na později', () => {
    const toggleOf = (itemId: string) =>
      within(document.querySelector(`[data-item="${itemId}"]`) as HTMLElement).getByRole('button', { name: 'Uložit na později' });
    const openSaved = () => fireEvent.mouseDown(screen.getByRole('tab', { name: /Uloženo na později/ }));
    const openEdition = () => fireEvent.mouseDown(screen.getByRole('tab', { name: 'Vydání' }));

    it('one click saves without leaving the edition; the item shows in the collection with its edition date; toggling is consistent', async () => {
      const f = await setup();
      expect(toggleOf('stalo_se.0').getAttribute('aria-pressed')).toBe('false');
      fireEvent.click(toggleOf('stalo_se.0'));
      expect(toggleOf('stalo_se.0').getAttribute('aria-pressed')).toBe('true');       // immediately
      await waitFor(() => expect(f.api.save).toHaveBeenCalledWith(4, 'stalo_se.0'));
      expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('odpolední vydání');  // still reading the edition
      expect(screen.queryByRole('dialog')).toBeNull();

      openSaved();
      const list = await screen.findByTestId('saved-list');
      expect(within(list).getAllByRole('article')).toHaveLength(1);
      expect(within(list).getByText(/Z vydání/).textContent).toContain('odpolední');
      // Remove from the collection → gone there and unpressed in the edition.
      fireEvent.click(within(list).getByRole('button', { name: 'Uložit na později' }));
      await waitFor(() => expect(f.api.unsave).toHaveBeenCalledWith(4, 'stalo_se.0', undefined));
      expect(await screen.findByText('Zatím tu nemáte žádné uložené položky.')).toBeTruthy();
      openEdition();
      await waitFor(() => expect(toggleOf('stalo_se.0').getAttribute('aria-pressed')).toBe('false'));
    });

    it('newest save is first; a failed write shows an error, restores the real state and can be retried', async () => {
      const f = await setup();
      fireEvent.click(toggleOf('stalo_se.0'));
      await waitFor(() => expect(toggleOf('stalo_se.0').getAttribute('aria-pressed')).toBe('true'));
      const second = newest.sections.flatMap((s) => s.items).find((i) => i.id !== 'stalo_se.0')!;
      f.api.save.mockRejectedValueOnce(new ApiError(500, 'internal error', null));
      fireEvent.click(toggleOf(second.id));
      expect((await screen.findByRole('alert')).textContent).toMatch(/nepodařilo uložit/);
      await waitFor(() => expect(toggleOf(second.id).getAttribute('aria-pressed')).toBe('false'));
      fireEvent.click(toggleOf(second.id));
      await waitFor(() => expect(toggleOf(second.id).getAttribute('aria-pressed')).toBe('true'));
      openSaved();
      const list = await screen.findByTestId('saved-list');
      expect(within(list).getAllByRole('article').map((a) => a.getAttribute('data-item'))).toEqual([second.id, 'stalo_se.0']);
    });

    it('is available without any edition, survives a reload and opens sources of an expired edition', async () => {
      const gone = fx.buildView(1, NOW - 80 * H, 'ranní', 'scheduled', 'full');
      savedViews.set(1, gone);
      const it0 = gone.sections.flatMap((s) => s.items).find((i) => i.sources.length > 0)!;
      saved.push({ editionId: 1, itemId: it0.id, savedAt: NOW - 79 * H,
        edition: { publishedAt: gone.publishedAt, label: gone.label, trigger: gone.trigger }, item: it0 });
      const f = fakeApi([]);
      render(<App api={f.api} eventSource={() => new FakeEventSource()} />);
      expect(await screen.findByTestId('empty-state')).toBeTruthy();         // no edition at all
      openSaved();
      const list = await screen.findByTestId('saved-list');
      fireEvent.click(within(list).getAllByRole('button', { name: new RegExp(`^${it0.sources[0].ref} `) })[0]);
      expect(await screen.findByTestId('source-panel')).toBeTruthy();
      expect(f.api.savedSource).toHaveBeenCalledWith(1, it0.id, it0.sources[0].ref);
      expect(f.api.source).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Chybí něco?' })).toBeNull();
    });

    it('SSE saved_changed re-reads the collection (sync between views and tabs)', async () => {
      const f = await setup();
      const es = FakeEventSource.last!;
      const before = f.api.saved.mock.calls.length;
      await f.api.save(4, 'stalo_se.0');
      act(() => es.emit('saved_changed', { editionId: 4, itemId: 'stalo_se.0', saved: true }));
      await waitFor(() => expect(f.api.saved.mock.calls.length).toBeGreaterThan(before));
      await waitFor(() => expect(toggleOf('stalo_se.0').getAttribute('aria-pressed')).toBe('true'));
    });
  });

  describe('Zjisti víc', () => {
    const itemEl = (itemId: string) => document.querySelector(`[data-item="${itemId}"]`) as HTMLElement;
    const researchBtn = (itemId: string) => itemEl(itemId).querySelector('.research-btn') as HTMLButtonElement;

    it('starts a research on click, saves the item, shows progress; closing and reopening never starts another one', async () => {
      const f = await setup();
      expect(researchBtn('stalo_se.0').textContent).toBe('Zjisti víc');
      fireEvent.click(researchBtn('stalo_se.0'));
      const panel = await screen.findByTestId('research-panel');
      expect(f.api.startResearch).toHaveBeenCalledTimes(1);
      expect(within(panel).getByRole('status').textContent).toMatch(/Rešerše běží/);
      expect(within(panel).getByRole('button', { name: 'Zrušit' })).toBeTruthy();
      expect(within(panel).getByTestId('research-budget').textContent).toMatch(/ekvivalent ceny podle ceníku API/);
      // Closed panel: the item is saved and still shows the running research.
      fireEvent.click(screen.getByRole('button', { name: 'Zavřít' }));
      await waitFor(() => expect(screen.queryByTestId('research-panel')).toBeNull());
      await waitFor(() => expect(toggleOf2('stalo_se.0').getAttribute('aria-pressed')).toBe('true'));
      expect(researchBtn('stalo_se.0').textContent).toMatch(/Rešerše běží/);
      // Finished in the background (SSE) → reopening shows the result, nothing new is started.
      researches.set('4/stalo_se.0', fx.research(4, 'stalo_se.0', 'Položka', NOW, 'ok'));
      act(() => FakeEventSource.last!.emit('research_changed', { editionId: 4, itemId: 'stalo_se.0', status: 'ok' }));
      await waitFor(() => expect(researchBtn('stalo_se.0').textContent).toBe('Rešerše'));
      fireEvent.click(researchBtn('stalo_se.0'));
      const again = await screen.findByTestId('research-panel');
      expect(f.api.startResearch).toHaveBeenCalledTimes(1);
      expect(await within(again).findByText(/nový malý model/)).toBeTruthy();
      // Sources and caveats are collapsible; only http(s) sources are links.
      const details = [...again.querySelectorAll('details')].map((d) => d.querySelector('summary')!.textContent);
      expect(details).toEqual(['Zdroje (3)', 'Nejistoty']);
      expect([...again.querySelectorAll('.research-sources a')].map((a) => a.getAttribute('href')))
        .toEqual(['https://vendor.example/news', 'https://bench.example/inkling']);
      expect(within(again).getByText('Podvržený').tagName).not.toBe('A');
    });

    it('suggested and custom follow-up questions; the conversation history stays', async () => {
      researches.set('4/stalo_se.0', fx.research(4, 'stalo_se.0', 'Položka', NOW, 'ok'));
      const f = await setup();
      await waitFor(() => expect(researchBtn('stalo_se.0').textContent).toBe('Rešerše'));
      fireEvent.click(researchBtn('stalo_se.0'));
      const panel = await screen.findByTestId('research-panel');
      const next = await within(panel).findByTestId('research-next');
      fireEvent.click(within(next).getByRole('button', { name: 'Kolik paměti potřebuje kvantizace Q4?' }));
      await waitFor(() => expect(f.api.askResearch).toHaveBeenCalledWith(4, 'stalo_se.0', 'Kolik paměti potřebuje kvantizace Q4?', 'suggested'));
      expect(await within(panel).findByText(/Hledám odpověď/)).toBeTruthy();
      expect(within(panel).queryByTestId('research-next')).toBeNull();          // no concurrent question
      // The answer arrives (SSE) with three new questions; a custom question follows.
      researches.set('4/stalo_se.0', fx.research(4, 'stalo_se.0', 'Položka', NOW, 'ok',
        [{ question: 'Kolik paměti potřebuje kvantizace Q4?', source: 'suggested' }]));
      act(() => FakeEventSource.last!.emit('research_changed', { editionId: 4, itemId: 'stalo_se.0', status: 'ok' }));
      const next2 = await within(panel).findByTestId('research-next');
      expect(within(next2).getAllByRole('button').map((b) => b.textContent)).toEqual(['Další otázka 1a?', 'Další otázka 1b?', 'Další otázka 1c?', 'Zeptat se']);
      fireEvent.change(within(next2).getByRole('textbox'), { target: { value: 'A co licence?' } });
      fireEvent.click(within(next2).getByRole('button', { name: 'Zeptat se' }));
      await waitFor(() => expect(f.api.askResearch).toHaveBeenLastCalledWith(4, 'stalo_se.0', 'A co licence?', 'custom'));
      const turns = within(panel).getAllByTestId('research-turn');
      expect(turns).toHaveLength(3);
      expect(turns[1].textContent).toMatch(/Navržená otázka: Kolik paměti/);
      expect(turns[2].textContent).toMatch(/Váš dotaz: A co licence\?/);
    });

    it('a failed research offers a retry; a budget refusal is explained', async () => {
      researches.set('4/stalo_se.0', fx.research(4, 'stalo_se.0', 'Položka', NOW, 'failed'));
      const f = await setup();
      await waitFor(() => expect(researchBtn('stalo_se.0').textContent).toBe('Rešerše nedokončena'));
      fireEvent.click(researchBtn('stalo_se.0'));
      const panel = await screen.findByTestId('research-panel');
      expect(within(panel).getByText(/Vypršel časový limit/)).toBeTruthy();
      fireEvent.click(within(panel).getByRole('button', { name: 'Zkusit znovu' }));
      await waitFor(() => expect(f.api.retryResearch).toHaveBeenCalledWith(4, 'stalo_se.0'));
      expect(await within(panel).findByText(/Rešerše běží/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Zavřít' }));
      const other = newest.sections.flatMap((s) => s.items).find((i) => i.id !== 'stalo_se.0')!;
      f.api.startResearch.mockRejectedValueOnce(new ApiError(409, 'exhausted', 'budget_exhausted'));
      fireEvent.click(researchBtn(other.id));
      expect((await screen.findByRole('alert')).textContent).toMatch(/rozpočet rešerší je vyčerpaný/);
    });

    it('removing a saved item with a research asks; deletion needs the explicit choice', async () => {
      researches.set('4/stalo_se.0', fx.research(4, 'stalo_se.0', 'Položka', NOW, 'ok'));
      const f = await setup();
      await f.api.save(4, 'stalo_se.0');
      act(() => FakeEventSource.last!.emit('saved_changed', { editionId: 4, itemId: 'stalo_se.0', saved: true }));
      await waitFor(() => expect(toggleOf2('stalo_se.0').getAttribute('aria-pressed')).toBe('true'));
      await waitFor(() => expect(researchBtn('stalo_se.0').textContent).toBe('Rešerše'));
      fireEvent.click(toggleOf2('stalo_se.0'));
      const dialog = await screen.findByTestId('remove-saved-dialog');
      expect(f.api.unsave).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Zrušit' }));
      await waitFor(() => expect(screen.queryByTestId('remove-saved-dialog')).toBeNull());
      expect(f.api.unsave).not.toHaveBeenCalled();
      fireEvent.click(toggleOf2('stalo_se.0'));
      fireEvent.click(within(await screen.findByTestId('remove-saved-dialog')).getByRole('button', { name: 'Odebrat a smazat rešerši' }));
      await waitFor(() => expect(f.api.unsave).toHaveBeenCalledWith(4, 'stalo_se.0', 'delete'));
      await waitFor(() => expect(researchBtn('stalo_se.0').textContent).toBe('Zjisti víc'));
    });
  });

  describe('Vyřízeno', () => {
    const itemEl = (itemId: string) => document.querySelector(`[data-item="${itemId}"]`) as HTMLElement | null;
    const doneBtn = (itemId: string) => within(itemEl(itemId)!).getByRole('button', { name: 'Vyřízeno' });

    const doneSection = () => document.querySelector('[data-section="vyrizeno"]') as HTMLElement | null;
    const marker = (itemId: string) => document.querySelector(`[data-done-marker="${itemId}"]`) as HTMLElement | null;

    it('a handled item is only in "Vyřízeno (N)", nowhere in its section; focus follows it there, undo brings it back', async () => {
      const f = await setup();
      const sectionOf = itemEl('stalo_se.0')!.closest('section')!;
      const btn = doneBtn('stalo_se.0');
      btn.focus();
      fireEvent.click(btn);
      await waitFor(() => expect(itemEl('stalo_se.0')).toBeNull());
      expect(f.api.markDone).toHaveBeenCalledWith(4, 'stalo_se.0');
      expect(document.querySelector('.toast')).toBeNull();
      expect(document.querySelector('[data-done-marker]')).toBeNull();             // no in-place marker in the section
      expect(sectionOf.querySelector('[data-item="stalo_se.0"]')).toBeNull();
      const sec = doneSection()!;
      const title = within(sec).getByRole('button', { expanded: false });
      await waitFor(() => expect(document.activeElement).toBe(title));
      fireEvent.click(title);
      const it0 = await waitFor(() => within(sec).getByText((_, el) => el?.getAttribute('data-item') === 'stalo_se.0'));
      fireEvent.click(within(it0).getByRole('button', { name: 'Vrátit' }));
      await waitFor(() => expect(f.api.undoDone).toHaveBeenCalledWith(4, 'stalo_se.0'));
      await waitFor(() => expect(doneSection()).toBeNull());
      expect(itemEl('stalo_se.0')!.closest('section')).toBe(sectionOf);
      expect(f.api.save).not.toHaveBeenCalled();               // handling is neither saving nor feedback
      expect(f.api.feedback).not.toHaveBeenCalled();
    });

    it('"Vyřízeno (N)" at the end lists only titles; a title expands the original item with "Vrátit"; survives a reload', async () => {
      dones.set('4/stalo_se.0', { editionId: 4, itemId: 'stalo_se.0', status: 'done', createdAt: NOW, updatedAt: NOW, sources: [] });
      const f = await setup();
      const sec = await waitFor(() => doneSection()!);
      expect(within(sec).getByRole('heading').textContent).toBe('Vyřízeno (1)');
      const sections = [...document.querySelectorAll('section.sec')];
      expect(sections[sections.length - 1]).toBe(sec);                    // the last section of the edition
      expect(itemEl('stalo_se.0')).toBeNull();                             // collapsed: title only, no summary, sources, actions
      expect(marker('stalo_se.0')).toBeNull();                             // handled before this session: no in-place marker
      const title = within(sec).getByRole('button', { expanded: false });
      expect(within(sec).getAllByRole('button')).toHaveLength(1);
      fireEvent.click(title);
      const it0 = await waitFor(() => within(sec).getByText((_, el) => el?.getAttribute('data-item') === 'stalo_se.0'));
      expect(it0.className).toContain('is-done');
      expect(title.getAttribute('aria-expanded')).toBe('true');
      fireEvent.click(within(it0).getByRole('button', { name: 'Vrátit' }));
      await waitFor(() => expect(f.api.undoDone).toHaveBeenCalledWith(4, 'stalo_se.0'));
      await waitFor(() => expect(doneSection()).toBeNull());               // empty → not shown
      await waitFor(() => expect(within(itemEl('stalo_se.0')!).getByRole('button', { name: 'Vyřízeno' })).toBeTruthy());
    });

    it('the list follows marking immediately; no section without handled items', async () => {
      await setup();
      expect(doneSection()).toBeNull();
      fireEvent.click(doneBtn('stalo_se.0'));
      await waitFor(() => expect(doneSection()).not.toBeNull());
      expect(within(doneSection()!).getByRole('heading').textContent).toBe('Vyřízeno (1)');
      expect(screen.queryByRole('checkbox', { name: /Zobrazit vyřízené/ })).toBeNull();
    });

    it('a partial result keeps the item, shows every source with a re-authorization link and offers finish / revert', async () => {
      doneFails.add('stalo_se.0');
      const f = await setup();
      const btn = doneBtn('stalo_se.0');
      btn.focus();
      fireEvent.click(btn);
      const alert = await waitFor(() => within(itemEl('stalo_se.0')!).getByRole('alert'));
      // Under the item's own title (never reading as the previous item's error); focus moves to the way out.
      const head = itemEl('stalo_se.0')!.querySelector('.item-head')!;
      expect(head.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await waitFor(() => expect(document.activeElement).toBe(within(alert).getByRole('button', { name: 'Dokončit archivaci' })));
      expect(within(alert).getByRole('button', { name: 'Vrátit' })).toBeTruthy();
      expect(alert.textContent).toMatch(/není vyřízená/);
      expect(alert.textContent).toMatch(/znovu autorizovat/);
      expect(within(alert).getByRole('link', { name: 'Znovu autorizovat' }).getAttribute('href')).toBe('/auth/google?hint=a%40example.cz');
      expect(document.querySelector('[data-done-marker]')).toBeNull();
      doneFails.delete('stalo_se.0');
      fireEvent.click(within(alert).getByRole('button', { name: 'Dokončit archivaci' }));
      await waitFor(() => expect(itemEl('stalo_se.0')).toBeNull());
      expect(f.api.markDone).toHaveBeenCalledTimes(2);
    });
  });

  it('an expired edition (410) falls back to the newest with a notice', async () => {
    window.history.replaceState(null, '', '/#/vydani/1');
    const f = fakeApi([older, newest]);
    render(<App api={f.api} eventSource={() => new FakeEventSource()} />);
    expect(await screen.findByText(/už není dostupné/)).toBeTruthy();
    await waitFor(() => expect(f.api.edition).toHaveBeenLastCalledWith(4));
  });

  it('Nastavení: the header link opens #/nastaveni with the policy section, SSE policy_changed re-reads it, back returns to the edition', async () => {
    const f = await setup();
    const link = screen.getByRole('link', { name: 'Nastavení' });
    expect(link.getAttribute('href')).toBe('#/nastaveni');
    act(() => { window.location.hash = '#/nastaveni'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(await screen.findByRole('heading', { name: 'Redakční politika' })).toBeTruthy();
    await waitFor(() => expect(f.api.policy).toHaveBeenCalledTimes(1));
    expect(window.location.hash).toBe('#/nastaveni');
    act(() => FakeEventSource.last!.emit('policy_changed', { what: 'proposal' }));
    await waitFor(() => expect(f.api.policy).toHaveBeenCalledTimes(2));
    const back = screen.getByRole('link', { name: '← Zpět na vydání' });
    expect(back.getAttribute('href')).toBe('#/vydani/4');
    act(() => { window.location.hash = '#/vydani/4'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(await screen.findAllByRole('article')).not.toHaveLength(0);
    expect(screen.queryByRole('heading', { name: 'Redakční politika' })).toBeNull();
  });
});
