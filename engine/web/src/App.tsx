import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AuthMessageDto, DoneMessageDto, DoneStateDto, EditionListItem, IncomingDto, EditionView as EditionViewDto, FeedbackInput, ResearchStatus, SavedItemDto, ServerEvent, SourceRow, StatusDto,
  ViewItem,
} from '../../src/types.ts';
import { ApiError, browserEventSource, connectEvents, createApi, type Api, type EventSourceFactory } from './api';
import { formatTime } from './lib/format';
import { segsToPlain } from './lib/segments';
import { Masthead, MastTop } from './components/Masthead';
import { PolicySettings } from './components/policy/PolicySettings';
import { LiveBar, type AdHocState, type SyncState } from './components/LiveBar';
import { AuthMessages } from './components/AuthMessages';
import { Incoming } from './components/Incoming';
import { msgKey, type MessageDoneActions } from './components/DoneMessages';
import { BootstrapPanel } from './components/BootstrapPanel';
import { EditionView, savedKey, type ItemFeedbackType } from './components/Edition';
import { SourceList } from './components/SourceList';
import { SourcePanel, type SourceTarget } from './components/SourcePanel';
import { SavedList } from './components/SavedList';
import { FeedbackDialog, type FeedbackTarget } from './components/FeedbackDialog';
import { ResearchPanel, type ResearchTarget } from './components/ResearchPanel';
import { RemoveSavedDialog, type RemoveTarget } from './components/RemoveSavedDialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './components/ui/tabs';
import { LinkApiContext } from './components/RichText';
import { ExplainApiContext } from './components/Explain';

const newestId = (list: EditionListItem[]): number | null =>
  list.reduce<EditionListItem | null>((a, e) => (!a || e.publishedAt > a.publishedAt || (e.publishedAt === a.publishedAt && e.id > a.id) ? e : a), null)?.id ?? null;

const hashId = (): number | null => {
  const m = /^#\/vydani\/(\d+)$/.exec(window.location.hash);
  return m ? Number(m[1]) : null;
};

// V0.2 "Kalibrace redakce": the settings view lives at #/nastaveni; everything else is the edition view.
type Page = 'edition' | 'settings';
const SETTINGS_HASH = '#/nastaveni';
const hashPage = (): Page => (window.location.hash === SETTINGS_HASH ? 'settings' : 'edition');

const feedbackKey = (f: Pick<FeedbackInput, 'type' | 'itemId' | 'sourceRef'>) => `${f.type}:${f.itemId ?? f.sourceRef ?? ''}`;

export function App({ api: apiProp, eventSource = browserEventSource }: { api?: Api; eventSource?: EventSourceFactory }) {
  const api = useMemo(() => apiProp ?? createApi(), [apiProp]);
  // V0.2 "Odhlášení newsletteru": stable object, so the dialog loads its offer once per opened target.
  const unsubscribeApi = useMemo(() => ({ options: api.unsubscribeOptions, resolve: api.resolveUnsubscribe }), [api]);
  const [status, setStatus] = useState<StatusDto | null>(null);
  const [clockSkew, setClockSkew] = useState(0);
  const [editions, setEditions] = useState<EditionListItem[] | null>(null);
  const [currentId, setCurrentId] = useState<number | null>(hashId);
  const [view, setView] = useState<EditionViewDto | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sources, setSources] = useState<SourceRow[] | null>(null);
  const [given, setGiven] = useState<Set<string>>(new Set());
  const [auth, setAuth] = useState<AuthMessageDto[]>([]);
  // V0.2 "Příchozí pošta": the incoming list, handled single messages, requests in flight; re-read on incomingRev changes.
  const [incoming, setIncoming] = useState<IncomingDto | null>(null);
  const [doneMsgs, setDoneMsgs] = useState<DoneMessageDto[]>([]);
  const [msgPending, setMsgPending] = useState<ReadonlySet<string>>(new Set());
  const incomingRev = useRef<string | null>(null);
  // Short confirmation right after handling a message, with "Vrátit" (the "Vyřízeno (N)" section keeps it for 24 h).
  const [doneToast, setDoneToast] = useState<{ account: string; gmailId: string; subject: string } | null>(null);
  useEffect(() => {
    if (!doneToast) return;
    const h = setTimeout(() => setDoneToast(null), 8000);
    return () => clearTimeout(h);
  }, [doneToast]);
  const [connected, setConnected] = useState(true);
  const [adhoc, setAdhoc] = useState<AdHocState>({ kind: 'idle' });
  const [syncState, setSyncState] = useState<SyncState>({ kind: 'idle' });
  const [tab, setTab] = useState('edition');
  const [sourceTarget, setSourceTarget] = useState<SourceTarget | null>(null);
  // Uloženo na později: the server list is the truth; `pendingSave` holds the optimistic state of toggles still in flight.
  const [saved, setSaved] = useState<SavedItemDto[] | null>(null);
  const [savedError, setSavedError] = useState<string | null>(null);
  const [pendingSave, setPendingSave] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [saveError, setSaveError] = useState<string | null>(null);
  const pendingRef = useRef(pendingSave);
  pendingRef.current = pendingSave;
  const [feedback, setFeedback] = useState<FeedbackTarget | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  // Zjisti víc (V0.2): research states of all accessible items (button labels, also with the panel closed), the open
  // panel, and a version bumped by SSE so an open panel re-reads its research.
  const [research, setResearch] = useState<ReadonlyMap<string, ResearchStatus>>(new Map());
  const [researchTarget, setResearchTarget] = useState<ResearchTarget | null>(null);
  const [researchVersion, setResearchVersion] = useState(0);
  const [removeTarget, setRemoveTarget] = useState<RemoveTarget | null>(null);
  const researchRef = useRef(research);
  researchRef.current = research;
  // Vyřízeno (V0.2): active operations of the shown edition by item id and items with a request in flight. Handled items
  // are listed only in "Vyřízeno (N)" at the end of the edition (no toast, no in-place marker).
  const [done, setDone] = useState<ReadonlyMap<string, DoneStateDto>>(new Map());
  const [donePending, setDonePending] = useState<ReadonlySet<string>>(new Set());
  // Where focus goes once a mark / undo has rendered (only when the reader was working in that item).
  const [focusAfter, setFocusAfter] = useState<{ itemId: string; to: 'handled' | 'item' | 'problem' } | null>(null);
  // Nastavení (V0.2 "Kalibrace redakce"): the page and a version bumped by SSE `policy_changed` / resync (re-read when open).
  const [page, setPage] = useState<Page>(hashPage);
  const [policyVersion, setPolicyVersion] = useState(0);

  // "Following" = the reader is on the newest edition and should move to a freshly published one automatically.
  const following = useRef(hashId() === null);
  const currentRef = useRef(currentId);
  currentRef.current = currentId;
  // While a feedback dialog is open the reader is not moved to a newly published edition; the switch is applied on close.
  const feedbackRef = useRef<FeedbackTarget | null>(null);
  feedbackRef.current = feedback;
  const deferredId = useRef<number | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const s = await api.status();
      setStatus(s);
      incomingRev.current = s.incomingRev;
      setClockSkew(Date.now() - s.serverNow);
      setFatal(null);
    } catch (e) { setFatal((e as Error).message); }
  }, [api]);

  const loadEditions = useCallback(async () => {
    try {
      const list = await api.editions();
      setEditions(list);
      const cur = currentRef.current;
      if (following.current || cur === null || !list.some((e) => e.id === cur)) {
        if (cur !== null && !following.current && !list.some((e) => e.id === cur)) setNotice('Vydání už není dostupné (starší než 72 hodin). Zobrazuji nejnovější.');
        following.current = true;
        const next = newestId(list);
        if (feedbackRef.current && cur !== null && next !== cur && list.some((e) => e.id === cur)) deferredId.current = next;
        else { deferredId.current = null; setCurrentId(next); }
      }
    } catch (e) { setFatal((e as Error).message); }
  }, [api]);

  const loadSaved = useCallback(async () => {
    try { setSaved(await api.saved()); setSavedError(null); } catch (e) { setSavedError((e as Error).message); }
  }, [api]);

  const loadResearch = useCallback(async () => {
    try { setResearch(new Map((await api.researchList()).map((r) => [savedKey(r.editionId, r.itemId), r.status]))); } catch { /* keep */ }
  }, [api]);

  const loadDone = useCallback(async (editionId: number) => {
    try {
      const list = await api.doneList(editionId);
      if (currentRef.current === editionId) setDone(new Map(list.map((d) => [d.itemId, d])));
    } catch { /* keep */ }
  }, [api]);

  const loadAuth = useCallback(async () => {
    try { setAuth(await api.authMessages()); } catch { /* the panel stays as it was */ }
  }, [api]);

  const loadIncoming = useCallback(async () => {
    const [inc, dm] = await Promise.allSettled([api.incoming(), api.doneMessages()]);
    if (inc.status === 'fulfilled') setIncoming(inc.value);
    if (dm.status === 'fulfilled') setDoneMsgs(dm.value);
  }, [api]);

  const runDoneMessage = useCallback(async (account: string, gmailId: string, action: 'mark' | 'undo') => {
    const key = msgKey({ account, gmailId });
    const subject = [...(incoming?.items ?? []), ...auth].find((m) => msgKey(m) === key)?.subject ?? '';
    setMsgPending((s) => new Set(s).add(key));
    if (action === 'undo') setDoneToast((t) => (t && msgKey(t) === key ? null : t));
    try {
      const st = await (action === 'mark' ? api.markMessage(account, gmailId) : api.undoMessage(account, gmailId));
      if (action === 'mark' && st.status === 'done') setDoneToast({ account, gmailId, subject });
    } catch (e) {
      setSaveError(`${action === 'mark' ? 'Zprávu se nepodařilo vyřídit' : 'Vyřízení se nepodařilo zrušit'}: ${(e as Error).message}`);
    } finally {
      setMsgPending((s) => { const n = new Set(s); n.delete(key); return n; });
      await Promise.all([loadIncoming(), loadAuth()]);
    }
  }, [api, loadIncoming, loadAuth, incoming, auth]);

  const msgActions = useMemo<MessageDoneActions>(() => ({
    pending: msgPending,
    onDone: (a, g) => void runDoneMessage(a, g, 'mark'),
    onUndo: (a, g) => void runDoneMessage(a, g, 'undo'),
  }), [msgPending, runDoneMessage]);

  useEffect(() => {
    if (feedback === null && deferredId.current !== null) {
      const id = deferredId.current;
      deferredId.current = null;
      if (following.current) setCurrentId(id);
    }
  }, [feedback]);

  const resync = useCallback(() => {
    void loadStatus(); void loadEditions(); void loadAuth(); void loadSaved(); void loadResearch(); void loadIncoming();
    setPolicyVersion((v) => v + 1);
  },
    [loadStatus, loadEditions, loadAuth, loadSaved, loadResearch, loadIncoming]);

  useEffect(() => { resync(); }, [resync]);

  // Current edition + its sources + feedback already given.
  useEffect(() => {
    if (currentId === null) { setView(null); setSources(null); return; }
    let live = true;
    setSources(null);
    setGiven(new Set());
    setDone(new Map());
    void loadDone(currentId);
    api.edition(currentId).then((v) => { if (live) { setView(v); setNotice((n) => (n?.startsWith('Vydání už') ? n : null)); } }, (e: unknown) => {
      if (!live) return;
      if (e instanceof ApiError && (e.status === 410 || e.status === 404)) {
        setNotice(e.status === 410 ? 'Vydání už není dostupné (starší než 72 hodin). Zobrazuji nejnovější.' : 'Vydání neexistuje. Zobrazuji nejnovější.');
        following.current = true;
        void loadEditions();
      } else setNotice(`Vydání se nepodařilo načíst: ${(e as Error).message}`);
    });
    api.sources(currentId).then((r) => { if (live) setSources(r); }, () => { if (live) setSources([]); });
    api.feedbackList(currentId).then((l) => { if (live) setGiven(new Set(l.map(feedbackKey))); }, () => {});
    return () => { live = false; };
  }, [api, currentId, loadEditions, loadDone]);

  // URL hash ↔ selected edition (back/forward works).
  useEffect(() => {
    if (page === 'settings') return;
    const target = currentId === null ? '' : `#/vydani/${currentId}`;
    if (target && window.location.hash !== target) window.history.replaceState(null, '', target);
  }, [currentId, page]);
  useEffect(() => {
    const on = () => {
      setPage(hashPage());
      const id = hashId();
      if (id !== null && id !== currentRef.current) { following.current = false; setCurrentId(id); }
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  // Live updates: SSE carries only invalidations; everything is re-read over REST.
  useEffect(() => connectEvents(eventSource, {
    onConnection: setConnected,
    onResync: resync,
    onEvent: (e: ServerEvent) => {
      switch (e.type) {
        case 'status':
          setStatus(e.data); setClockSkew(Date.now() - e.data.serverNow);
          // The status is pushed only when it changes; a new incomingRev means new mail, a consumed queue or a handled message.
          if (incomingRev.current !== null && e.data.incomingRev !== incomingRev.current) { void loadIncoming(); void loadAuth(); }
          incomingRev.current = e.data.incomingRev;
          break;
        case 'build':
          void loadStatus();
          if (e.data.status === 'empty') setAdhoc({ kind: 'info', text: 'Nebylo co redigovat, nové vydání nevzniklo.' });
          else if (e.data.status === 'failed') setAdhoc({ kind: 'idle' });
          else if (e.data.status === 'published') setAdhoc({ kind: 'idle' });
          break;
        case 'edition_published': void loadEditions(); void loadStatus(); break;
        case 'auth_message': void loadAuth(); break;
        case 'editions_expired': void loadEditions(); break;
        case 'saved_changed': void loadSaved(); break;
        case 'policy_changed': setPolicyVersion((v) => v + 1); break;
        case 'done_changed': if (e.data.editionId === currentRef.current) void loadDone(e.data.editionId); break;
        case 'research_changed': {
          const { editionId, itemId, status: st } = e.data;
          void loadResearch();
          setResearchVersion((v) => v + 1);
          if (st === 'deleted') setResearchTarget((t) => (t && t.editionId === editionId && t.itemId === itemId ? null : t));
          break;
        }
      }
    },
  }), [eventSource, resync, loadStatus, loadEditions, loadAuth, loadSaved, loadResearch, loadDone]);

  // After the render that moved the item: focus its title in "Vyřízeno (N)" or, after undo, its "Vyřízeno" again.
  useEffect(() => {
    if (!focusAfter || donePending.has(focusAfter.itemId)) return;
    const { itemId, to } = focusAfter;
    const target = to === 'handled'
      ? [...document.querySelectorAll<HTMLElement>('[data-done-title]')].find((el) => el.dataset.doneTitle === itemId)
      : document.getElementById(`item-${itemId}`)?.querySelector<HTMLElement>(to === 'problem' ? '.done-actions button' : '.done-btn');
    target?.focus({ preventScroll: true });
    setFocusAfter(null);
  }, [focusAfter, donePending, done]);

  useEffect(() => {
    if (!saveError) return;
    const h = setTimeout(() => setSaveError(null), 6000);
    return () => clearTimeout(h);
  }, [saveError]);

  const savedKeys = useMemo(() => new Set((saved ?? []).map((x) => savedKey(x.editionId, x.itemId))), [saved]);
  const isSaved = (key: string) => pendingSave.get(key) ?? savedKeys.has(key);
  const shownSaved = useMemo(() => {
    const out = new Set(savedKeys);
    for (const [k, v] of pendingSave) { if (v) out.add(k); else out.delete(k); }
    return out;
  }, [savedKeys, pendingSave]);

  // One click toggles and the new state shows at once. A failed write reports the error and re-reads the real state,
  // so the toggle never pretends success. Clicks on a toggle still in flight are ignored.
  // Removing an item that has a research asks first whether the research goes too (RemoveSavedDialog).
  const toggleSave = async (editionId: number, itemId: string, label = '') => {
    const key = savedKey(editionId, itemId);
    if (pendingRef.current.has(key)) return;
    const want = !isSaved(key);
    if (!want && researchRef.current.has(key)) {
      setRemoveTarget({ editionId, itemId, label });
      return;
    }
    await applySave(editionId, itemId, want, false);
  };

  const applySave = async (editionId: number, itemId: string, want: boolean, deleteResearch: boolean) => {
    const key = savedKey(editionId, itemId);
    if (pendingRef.current.has(key)) return;
    const setPending = (fn: (m: Map<string, boolean>) => void) =>
      setPendingSave((prev) => { const m = new Map(prev); fn(m); pendingRef.current = m; return m; });
    setPending((m) => m.set(key, want));
    try {
      if (want) {
        const dto = await api.save(editionId, itemId);
        setSaved((list) => [dto, ...(list ?? []).filter((x) => savedKey(x.editionId, x.itemId) !== key)]);
      } else {
        await api.unsave(editionId, itemId, deleteResearch ? 'delete' : undefined);
        setSaved((list) => (list ?? []).filter((x) => savedKey(x.editionId, x.itemId) !== key));
        if (deleteResearch) {
          setResearch((m) => { const n = new Map(m); n.delete(key); return n; });
          setResearchTarget((t) => (t && savedKey(t.editionId, t.itemId) === key ? null : t));
        }
      }
      setSaveError(null);
    } catch (e) {
      const why = (e as Error).message;
      setSaveError(want ? `Položku se nepodařilo uložit: ${why}` : `Položku se nepodařilo odebrat: ${why}`);
      await loadSaved();
    } finally {
      setPending((m) => m.delete(key));
    }
  };

  // "Zjisti víc": an item without a research starts one (and is saved); otherwise only the panel opens.
  const openResearch = async (editionId: number, itemId: string) => {
    const key = savedKey(editionId, itemId);
    if (researchRef.current.has(key)) {
      setResearchTarget({ editionId, itemId });
      return;
    }
    try {
      const dto = await api.startResearch(editionId, itemId);
      setResearch((m) => new Map(m).set(key, dto.status));
      setResearchTarget({ editionId, itemId });
      void loadSaved();
    } catch (e) {
      const code = e instanceof ApiError ? e.code : null;
      setSaveError(code === 'budget_exhausted' ? 'Denní rozpočet rešerší je vyčerpaný. Ostatní funkce ReMailu běží dál.'
        : code === 'unavailable' ? 'Rešeršní agent (Claude Code) není dostupný.'
          : `Rešerši se nepodařilo spustit: ${(e as Error).message}`);
    }
  };

  // "Vyřízeno": mark (or finish) and revert. The result is the real state from the server; nothing is assumed.
  const runDone = async (editionId: number, itemId: string, action: 'mark' | 'undo') => {
    if (donePending.has(itemId)) return;
    setDonePending((s) => new Set(s).add(itemId));
    // Was the reader working inside this item? Then focus follows it to "Vyřízeno (N)" / back to its section.
    const holder = document.activeElement?.closest<HTMLElement>('[data-item]');
    const focusInside = !!holder && holder.dataset.item === itemId;
    try {
      const dto = action === 'mark' ? await api.markDone(editionId, itemId) : await api.undoDone(editionId, itemId);
      if (currentRef.current === editionId) {
        setDone((m) => {
          const n = new Map(m);
          if (dto.status === 'undone') n.delete(itemId); else n.set(itemId, dto);
          return n;
        });
        if (focusInside) setFocusAfter({ itemId, to: dto.status === 'done' ? 'handled' : dto.status === 'undone' ? 'item' : 'problem' });
      }
    } catch (e) {
      const why = (e as Error).message;
      setSaveError(action === 'mark' ? `Položku se nepodařilo vyřídit: ${why}` : `Vyřízení se nepodařilo zrušit: ${why}`);
      void loadDone(editionId);
    } finally {
      setDonePending((s) => { const n = new Set(s); n.delete(itemId); return n; });
    }
  };

  const select = (id: number) => {
    deferredId.current = null;
    following.current = id === newestId(editions ?? []);
    setNotice(null);
    setCurrentId(id);
    window.history.pushState(null, '', `#/vydani/${id}`);
  };

  const triggerAdHoc = async () => {
    setAdhoc({ kind: 'sending' });
    try {
      await api.triggerEdition();
      following.current = true;
      setAdhoc({ kind: 'info', text: 'Mimořádné vydání se sestavuje.' });
    } catch (e) {
      const code = e instanceof ApiError ? e.code : null;
      setAdhoc({ kind: 'error', text: code === 'busy' ? 'Redakce už probíhá, nové vydání nelze spustit souběžně.'
        : code === 'bootstrap_unresolved' ? 'Nejdřív je potřeba dokončit inicializaci.' : `Spuštění selhalo: ${(e as Error).message}` });
    }
    void loadStatus();
  };

  // Account results (ok, error, needs re-authorization) come back in the status; only a failed request is reported here.
  const syncNow = async () => {
    setSyncState({ kind: 'running' });
    try {
      const s = await api.syncNow();
      setStatus(s);
      setClockSkew(Date.now() - s.serverNow);
      setSyncState({ kind: 'idle' });
    } catch (e) {
      setSyncState({ kind: 'error', text: `Synchronizace selhala: ${(e as Error).message}` });
    }
  };

  const submitFeedback = async (t: FeedbackTarget, comment: string) => {
    // The edition is the one captured when the dialog was opened, never the one shown at submit time.
    const input: FeedbackInput = t.type === 'missing'
      ? { editionId: t.editionId, type: 'missing', sourceRef: t.sourceRef, ...(comment ? { comment } : {}) }
      : { editionId: t.editionId, type: t.type, itemId: t.itemId, ...(comment ? { comment } : {}) };
    await api.feedback(input);
    if (currentRef.current === t.editionId) setGiven((g) => new Set(g).add(feedbackKey(input)));
  };

  const onItemFeedback = (item: ViewItem, type: ItemFeedbackType) => {
    if (currentId !== null) setFeedback({ type, editionId: currentId, itemId: item.id, label: segsToPlain(item.title) });
  };
  const onMissing = (ref: string, label: string) => {
    if (currentId !== null) setFeedback({ type: 'missing', editionId: currentId, sourceRef: ref, label });
  };
  const goToItem = (id: string) => {
    setTab('edition');
    requestAnimationFrame(() => {
      const el = document.getElementById(`item-${id}`);
      el?.scrollIntoView?.({ block: 'start' });
      el?.classList.add('flash');
      setTimeout(() => el?.classList.remove('flash'), 1200);
    });
  };

  const viewShown = view && view.buildId === currentId ? view : null;
  const shownTab = tab === 'list' && !viewShown ? 'edition' : tab;
  const onEditionSource = (ref: string) => { if (currentId !== null) setSourceTarget({ kind: 'edition', editionId: currentId, ref }); };

  if (page === 'settings') {
    return (
      <div className="wrap">
        <header className="mast">
          <MastTop link={{ href: currentId === null ? '#/' : `#/vydani/${currentId}`, label: '← Zpět na vydání' }} />
          <div className="eyebrow">Nastavení</div>
          <h1>Nastavení redakce</h1>
        </header>
        <PolicySettings api={api} version={policyVersion} />
      </div>
    );
  }

  return (
    <div className="wrap">
      <Masthead view={viewShown} editions={editions ?? []} currentId={currentId} onSelect={select}>
        {notice && <div className="notice info" role="note">{notice}</div>}
      </Masthead>
      {fatal && !status && <div className="notice" role="alert">Server enginu neodpovídá: {fatal}</div>}
      {status && <LiveBar status={status} connected={connected} adhoc={adhoc} onAdHoc={triggerAdHoc}
        sync={syncState} onSync={syncNow} clockSkew={clockSkew} />}
      <AuthMessages items={auth} api={api} clockSkew={clockSkew} done={doneMsgs} actions={msgActions} />
      {status && status.bootstrap !== 'resolved' && <BootstrapPanel api={api} onChanged={resync} />}
      {(editions !== null || saved !== null) && (
        <LinkApiContext.Provider value={api.resolveLink}>
        <ExplainApiContext.Provider value={api}>
        <Tabs value={shownTab} onValueChange={setTab}>
          <TabsList aria-label="Pohled">
            <TabsTrigger value="edition">Vydání</TabsTrigger>
            <TabsTrigger value="incoming">Příchozí{incoming ? ` (${incoming.total})` : ''}</TabsTrigger>
            {viewShown && <TabsTrigger value="list">Všechny zprávy{sources ? ` (${sources.length})` : ''}</TabsTrigger>}
            <TabsTrigger value="saved">Uloženo na později{saved && saved.length > 0 ? ` (${saved.length})` : ''}</TabsTrigger>
          </TabsList>
          <TabsContent value="edition">
            {viewShown ? (
              <EditionView view={viewShown} onSource={onEditionSource} onItemFeedback={onItemFeedback} given={given}
                saved={shownSaved} onToggleSave={(id, it) => void toggleSave(id, it.id, segsToPlain(it.title))}
                research={research} onResearch={(id, it) => void openResearch(id, it.id)}
                done={{ states: done, pending: donePending,
                  onDone: (id, it) => void runDone(id, it.id, 'mark'),
                  onUndo: (id, it) => void runDone(id, it.id, 'undo') }} />
            ) : editions && editions.length === 0 ? <EmptyState status={status} /> : null}
          </TabsContent>
          {viewShown && (
            <TabsContent value="list">
              <SourceList rows={sources} view={viewShown} onSource={onEditionSource} onMissing={onMissing} onItem={goToItem} given={given} />
            </TabsContent>
          )}
          <TabsContent value="incoming">
            <Incoming data={incoming} done={doneMsgs} actions={msgActions} clockSkew={clockSkew} />
          </TabsContent>
          <TabsContent value="saved">
            <SavedList items={saved} error={savedError} isSaved={(x) => isSaved(savedKey(x.editionId, x.itemId))}
              onToggleSave={(x) => void toggleSave(x.editionId, x.itemId, segsToPlain(x.item.title))}
              research={research} onResearch={(x) => void openResearch(x.editionId, x.itemId)}
              onSource={(x, ref) => setSourceTarget({ kind: 'saved', editionId: x.editionId, itemId: x.itemId, ref })} />
          </TabsContent>
        </Tabs>
        </ExplainApiContext.Provider>
        </LinkApiContext.Provider>
      )}
      {saveError && <div className="toast" role="alert">{saveError}</div>}
      {doneToast && !saveError && (
        <div className="toast" role="status">
          Vyřízeno: {doneToast.subject || '(bez předmětu)'}{' '}
          <button type="button" className="link-btn" onClick={() => msgActions.onUndo(doneToast.account, doneToast.gmailId)}>Vrátit</button>
        </div>
      )}
      <SourcePanel api={api} target={sourceTarget} onClose={() => setSourceTarget(null)}
        onMissing={(ref, label) => { setSourceTarget(null); onMissing(ref, label); }} />
      <FeedbackDialog target={feedback} onClose={() => setFeedback(null)} onSubmit={submitFeedback} unsubscribe={unsubscribeApi} />
      <ResearchPanel api={api} target={researchTarget} version={researchVersion} onClose={() => setResearchTarget(null)}
        saved={researchTarget !== null && isSaved(savedKey(researchTarget.editionId, researchTarget.itemId))} />
      <RemoveSavedDialog target={removeTarget} onClose={() => setRemoveTarget(null)}
        onConfirm={(t, del) => { setRemoveTarget(null); void applySave(t.editionId, t.itemId, false, del); }} />
    </div>
  );
}

function EmptyState({ status }: { status: StatusDto | null }) {
  return (
    <div className="empty-state" data-testid="empty-state">
      <h2>Zatím tu není žádné vydání</h2>
      {status?.bootstrap !== 'resolved' ? <p>Vydání vzniknou po dokončení inicializace.</p>
        : <p>Další pravidelné vydání vyjde v {formatTime(status.nextSlot.utc)} ({status.nextSlot.label}). Vydání starší než 72 hodin se nezobrazují.</p>}
    </div>
  );
}
