import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ApplyProblem, ErrorCode, FeedbackState, PolicyOverviewDto } from '../../../../src/types.ts';
import type { Api } from '@/api';
import { formatTime, plural } from '@/lib/format';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { DocumentsPanel } from './DocumentsPanel';
import { FeedbackPanel } from './FeedbackPanel';
import { ProposalCard, type ProposalActions } from './ProposalCard';
import { RunsPanel } from './RunsPanel';
import { errorText } from './labels';

/** The API calls of the "Redakční politika" section (V0.2 "Kalibrace redakce"). */
export type PolicyApi = Pick<Api, 'policy' | 'policyVersion' | 'revertVersion' | 'analyzePolicy' | 'acceptProposal' | 'unacceptProposal'
  | 'rejectProposal' | 'rebaseProposal' | 'editProposal' | 'applyProposals' | 'confirmNoChange' | 'reopenFeedback'>;

type Tab = 'proposals' | 'feedback' | 'runs' | 'documents';

const flash = (id: string) => requestAnimationFrame(() => {
  const el = document.getElementById(id);
  el?.scrollIntoView?.({ block: 'center' });
  el?.classList.add('flash');
  setTimeout(() => el?.classList.remove('flash'), 1200);
});

/** "Redakční politika": analysis of the reader's feedback, proposals of changes with a diff, the decision on each of them,
 * a joint apply, the feedback lifecycle, past analyses and the versions of the profile and the editor prompt. Every
 * mutation is an explicit click; after each one (and on SSE `policy_changed`, via `version`) the overview is re-read. */
export function PolicySettings({ api, version = 0 }: { api: PolicyApi; version?: number }) {
  const [data, setData] = useState<PolicyOverviewDto | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [problems, setProblems] = useState<ReadonlyMap<number, ApplyProblem[]>>(new Map());
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('proposals');
  const [filter, setFilter] = useState<FeedbackState | null>(null);
  const [showDecided, setShowDecided] = useState(false);
  const [texts, setTexts] = useState<ReadonlyMap<number, string>>(new Map());
  const seq = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const d = await api.policy();
      if (mine !== seq.current) return;
      setData(d);
      setLoadError(null);
      setTexts((t) => new Map(t).set(d.active.prompt.id, d.active.prompt.text).set(d.active.profile.id, d.active.profile.text));
    } catch (e) {
      if (mine === seq.current) setLoadError(errorText(e));
    }
  }, [api]);

  useEffect(() => { void reload(); }, [reload, version]);

  const setError = (key: string, text: string | null) => setErrors((m) => {
    const n = new Map(m);
    if (text === null) n.delete(key); else n.set(key, text);
    return n;
  });

  /** Runs one mutation; the error stays next to the element of `key`. The overview is re-read in every case. */
  async function act(key: string, fn: () => Promise<unknown>, specific: Partial<Record<ErrorCode, string>> = {}): Promise<boolean> {
    if (busy.has(key)) return false;
    setBusy((b) => new Set(b).add(key));
    setError(key, null);
    setNotice(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(key, errorText(e, specific));
      return false;
    } finally {
      setBusy((b) => { const n = new Set(b); n.delete(key); return n; });
      await reload();
    }
  }

  const clearProblems = (id: number) => setProblems((m) => { if (!m.has(id)) return m; const n = new Map(m); n.delete(id); return n; });
  const actions: ProposalActions = {
    accept: (id) => { clearProblems(id); void act(`p:${id}`, () => api.acceptProposal(id)); },
    unaccept: (id) => { clearProblems(id); void act(`p:${id}`, () => api.unacceptProposal(id)); },
    edit: (id, text) => { clearProblems(id); return act(`p:${id}`, () => api.editProposal(id, text),
      { bad_request: 'Navrhované znění nesmí být prázdné ani shodné s původním textem.' }); },
    reject: (id, reason) => { clearProblems(id); return act(`p:${id}`, () => api.rejectProposal(id, reason || undefined)); },
    rebase: (id) => { clearProblems(id); void act(`p:${id}`, () => api.rebaseProposal(id),
      { conflict: 'Původní text se v aktuální verzi dokumentu nenachází právě jednou, návrh nelze převést. Zamítněte ho, nebo počkejte na novou analýzu.' }); },
    showFeedback: (id) => {
      const f = data?.feedback.find((x) => x.id === id);
      if (f) setFilter(f.state);
      setTab('feedback');
      flash(`policy-feedback-${id}`);
    },
  };

  const showProposal = (id: number) => {
    const p = data?.proposals.find((x) => x.id === id);
    if (p && p.status !== 'pending' && p.status !== 'accepted') setShowDecided(true);
    setTab('proposals');
    flash(`policy-proposal-${id}`);
  };

  const analyze = () => void act('analyze', () => api.analyzePolicy(), {
    busy: 'Analýza už probíhá.', bad_request: 'Není co analyzovat: žádná zpětná vazba nečeká na vyhodnocení.',
  });

  const accepted = useMemo(() => (data?.proposals ?? []).filter((p) => p.status === 'accepted'), [data]);
  const apply = () => {
    const ids = accepted.map((p) => p.id);
    if (ids.length === 0) return;
    void act('apply', async () => {
      const r = await api.applyProposals(ids);
      if (r.applied) {
        setProblems(new Map());
        setNotice(`Změny jsou aplikované. ${r.versions.length === 1 ? 'Nová verze' : 'Nové verze'}: ${r.versions.map((v) => v.label).join(', ')}. `
          + 'Použije se od příštího vydání; rozpracované vydání dokončí s původní konfigurací.');
      } else {
        const m = new Map<number, ApplyProblem[]>();
        for (const p of r.problems) m.set(p.proposalId, [...(m.get(p.proposalId) ?? []), p]);
        setProblems(m);
      }
    });
  };

  const loadText = (id: number) => {
    if (texts.has(id)) return;
    api.policyVersion(id).then((v) => setTexts((t) => new Map(t).set(v.id, v.text)), (e: unknown) => setError(`v:${id}`, errorText(e)));
  };
  const revert = (id: number) => void act(`v:${id}`, async () => {
    const v = await api.revertVersion(id);
    setNotice(`Vznikla nová verze ${v.label} se zněním starší verze. Použije se od příštího vydání.`);
  }, { bad_request: 'Verze má stejné znění jako aktuální verze, nebo by poškodila zástupné značky promptu.' });

  if (!data) {
    return loadError ? <div className="notice" role="alert">Redakční politiku se nepodařilo načíst: {loadError}</div>
      : <p className="meta"><span className="spin" aria-hidden="true" />Načítám redakční politiku…</p>;
  }

  const open = data.proposals.filter((p) => p.status === 'pending' || p.status === 'accepted');
  const staleAccepted = accepted.filter((p) => p.stale).length;
  const decided = data.proposals.filter((p) => p.status === 'rejected' || p.status === 'applied');
  const running = data.runs.find((r) => r.status === 'running');
  const activeIds = new Set([data.active.prompt.id, data.active.profile.id]);
  const labelOf = (id: number | null) => (id === null ? undefined : data.versions.find((v) => v.id === id)?.label);
  const createdOf = (id: number) => data.versions.find((v) => v.id === id)?.createdAt;
  const fbFilter: FeedbackState = filter
    ?? (data.feedback.some((f) => f.state === 'unanalyzed') ? 'unanalyzed' : data.feedback.some((f) => f.state === 'analyzed') ? 'analyzed' : 'closed');
  // A refused apply reports its problems on the cards; the generic message is only for request failures.
  const applyError = errors.get('apply');
  const applyRefused = problems.size > 0;
  const pendingFeedback = data.feedback.filter((f) => f.state !== 'closed').length;

  return (
    <section className="pol" aria-labelledby="policy-title">
      <h2 id="policy-title" className="pol-title">Redakční politika</h2>
      <p className="pol-lead">
        Zpětná vazba z vydání se tu vyhodnocuje a mění profil nebo redakční prompt. Analytik jen navrhuje; dokumenty se změní až
        aplikací přijatých návrhů a nová verze platí od příštího vydání.
      </p>
      <div className="live pol-bar">
        {/* One primary action per screen: with open proposals it is "Aplikovat přijaté", otherwise starting an analysis. */}
        <button type="button" className={open.length > 0 ? 'secondary' : 'primary'}
          disabled={data.analyzable === 0 || data.analyzing || busy.has('analyze')} onClick={analyze}>
          Analyzovat zpětnou vazbu ({data.analyzable})
        </button>
        {data.analyzing ? (
          <span role="status"><span className="spin" aria-hidden="true" />
            Analýza{running ? ` #${running.id}` : ''} probíhá{running ? ` od ${formatTime(running.createdAt)}` : ''}; výsledek se zobrazí sám.
          </span>
        ) : data.analyzable === 0
          ? <span className="meta">Žádná zpětná vazba nečeká na analýzu.</span>
          : <span className="meta">{plural(data.analyzable, 'podnět čeká', 'podněty čekají', 'podnětů čeká')} na vyhodnocení.</span>}
        {errors.get('analyze') && <span className="warn-text" role="alert">{errors.get('analyze')}</span>}
      </div>
      {notice && <div className="notice info" role="status">{notice}</div>}
      {loadError && <div className="notice" role="alert">Obnovení se nepovedlo: {loadError}</div>}

      <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)} className="pol-tabs">
        <TabsList aria-label="Redakční politika">
          <TabsTrigger value="proposals">Návrhy změn{open.length > 0 ? ` (${open.length})` : ''}</TabsTrigger>
          <TabsTrigger value="feedback">Zpětná vazba{pendingFeedback > 0 ? ` (${pendingFeedback})` : ''}</TabsTrigger>
          <TabsTrigger value="runs">Analýzy</TabsTrigger>
          <TabsTrigger value="documents">Dokumenty</TabsTrigger>
        </TabsList>

        <TabsContent value="proposals">
          {open.length === 0 ? (
            <p className="empty-sec">Žádné nerozhodnuté návrhy. Nové vzniknou analýzou zpětné vazby.</p>
          ) : (
            <div className="pol-cards">
              {open.map((p) => (
                <ProposalCard key={`${p.id}:${p.edited ?? ''}`} p={p} baseCreatedAt={createdOf(p.baseVersion.id)} problems={problems.get(p.id) ?? []} error={errors.get(`p:${p.id}`) ?? null}
                  busy={busy.has(`p:${p.id}`) || busy.has('apply')} actions={actions} />
              ))}
            </div>
          )}
          {open.length > 0 && (
            <div className="pol-apply">
              <button type="button" className="primary" disabled={accepted.length === 0 || staleAccepted > 0 || busy.has('apply')} onClick={apply}>
                Aplikovat přijaté ({accepted.length})
              </button>
              <span className="meta">
                {accepted.length === 0 ? 'Nejdřív přijměte aspoň jeden návrh.'
                  : 'Aplikují se všechny přijaté návrhy najednou, nebo žádný. Zastaralé a konfliktní návrhy se neaplikují.'}
              </span>
              {staleAccepted > 0 && (
                <p className="warn-text" data-testid="stale-accepted">
                  {staleAccepted === 1 ? 'Jeden přijatý návrh je zastaralý' : `${staleAccepted} přijaté návrhy jsou zastaralé`}: dokud
                  {staleAccepted === 1 ? ' ho' : ' je'} nepřevedete na aktuální verzi (tlačítko u návrhu), neaplikuje se nic.
                </p>
              )}
              {applyRefused && <p className="warn-text" role="alert">Nic se neaplikovalo. Problémy jsou vyznačené u návrhů.</p>}
              {applyError && !applyRefused && <p className="warn-text" role="alert">{applyError}</p>}
            </div>
          )}
          {decided.length > 0 && (
            <details className="pol-decided" open={showDecided} onToggle={(e) => setShowDecided((e.target as HTMLDetailsElement).open)}>
              <summary>Rozhodnuté návrhy ({decided.length})</summary>
              <div className="pol-cards">
                {decided.map((p) => (
                  <ProposalCard key={p.id} p={p} baseCreatedAt={createdOf(p.baseVersion.id)} problems={[]} error={null} busy={false} actions={actions} appliedLabel={labelOf(p.appliedVersionId)} />
                ))}
              </div>
            </details>
          )}
        </TabsContent>

        <TabsContent value="feedback">
          <FeedbackPanel feedback={data.feedback} proposals={data.proposals} activeIds={activeIds} filter={fbFilter} onFilter={setFilter}
            busy={busy} errors={errors} onProposal={showProposal}
            onConfirm={(id) => void act(`f:${id}`, () => api.confirmNoChange(id))}
            onReopen={(id) => void act(`f:${id}`, () => api.reopenFeedback(id))} />
        </TabsContent>

        <TabsContent value="runs">
          <RunsPanel runs={data.runs} onProposal={showProposal} />
        </TabsContent>

        <TabsContent value="documents">
          <DocumentsPanel data={data} texts={texts} loadText={loadText} busy={busy} errors={errors} onRevert={revert} />
        </TabsContent>
      </Tabs>
    </section>
  );
}
