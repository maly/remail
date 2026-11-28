// Czech wording of the "Kalibrace redakce" section (V0.2). Pure data and functions.
import type {
  ApplyProblem, CalibrationConclusion, CalibrationRunStatus, ErrorCode, FeedbackState, FeedbackType, PolicyDoc, PolicyVersionDto,
  ProposalStatus,
} from '../../../../src/types.ts';
import { ApiError } from '@/api';

export const DOC_LABEL: Record<PolicyDoc, string> = { profile: 'Profil', prompt: 'Redakční prompt' };
export const DOC_ACC: Record<PolicyDoc, string> = { profile: 'profil', prompt: 'redakční prompt' };
export const DOC_OF: Record<PolicyDoc, string> = { profile: 'profilu', prompt: 'redakčního promptu' };

export const FEEDBACK_TYPE: Record<FeedbackType, string> = {
  missing: 'Chybí', underrated: 'Podhodnoceno', overrated: 'Nadhodnoceno', factual_error: 'Faktická chyba',
};

export const CONCLUSION: Record<CalibrationConclusion, string> = {
  profile: 'Změna profilu', prompt: 'Změna promptu', both: 'Změna profilu i promptu', no_change: 'Bez změny',
};

export const PROPOSAL_STATUS: Record<ProposalStatus, string> = {
  pending: 'Čeká na rozhodnutí', accepted: 'Přijato', rejected: 'Zamítnuto', applied: 'Aplikováno',
};

export const FEEDBACK_STATE: Record<FeedbackState, string> = {
  unanalyzed: 'Neanalyzovaná', analyzed: 'Analyzovaná', closed: 'Uzavřená',
};

export const RUN_STATUS: Record<CalibrationRunStatus, string> = { running: 'Probíhá', ok: 'Dokončena', failed: 'Selhala' };

const RUN_ERRORS: Record<string, string> = {
  invalid_output: 'výstup analytika neprošel kontrolou',
  timeout: 'analytik nestihl časový limit',
  truncated: 'výstup analytika byl useknutý',
  budget_exhausted: 'vyčerpaný denní rozpočet',
  budget_denied: 'vyčerpaný denní rozpočet',
  policy_denied: 'podmínky poskytovatele modelu nejsou splněné',
  interrupted: 'přerušeno restartem enginu',
  http_error: 'chyba poskytovatele modelu',
  transport_error: 'spojení s poskytovatelem modelu selhalo',
};
export const runError = (code: string | null): string => (code && RUN_ERRORS[code]) ?? (code ? `technická chyba (${code})` : 'neznámá chyba');

export function problemText(p: ApplyProblem): string {
  switch (p.reason) {
    case 'not_accepted': return 'Návrh není přijatý.';
    case 'stale': return 'Zastaralý: vychází ze starší verze dokumentu. Převeďte ho na aktuální verzi.';
    case 'not_found_in_base': return 'Původní text se v aktuální verzi dokumentu nenašel právě jednou.';
    case 'conflict': return p.withId !== undefined ? `Konflikt s návrhem #${p.withId}: oba mění stejný úsek textu.` : 'Konflikt s jiným návrhem.';
    case 'placeholders': return 'Výsledný prompt by měl poškozené zástupné značky {{kontext}} / {{profil}}.';
    case 'no_change': return 'Návrh by text dokumentu nezměnil.';
  }
}

export function originText(v: PolicyVersionDto, labelOf: (id: number) => string | undefined): string {
  if (v.origin === 'frozen') return `zmrazená${v.frozenFile ? ` (${v.frozenFile})` : ''}`;
  if (v.origin === 'revert') return `návrat k ${v.revertOf !== null ? (labelOf(v.revertOf) ?? `verzi ${v.revertOf}`) : 'starší verzi'}`;
  return v.proposalIds.length > 0 ? `schválené návrhy ${v.proposalIds.map((id) => `#${id}`).join(', ')}` : 'schválené návrhy';
}

const GENERIC: Partial<Record<ErrorCode, string>> = {
  busy: 'Analýza zpětné vazby už probíhá.',
  not_found: 'Záznam už neexistuje. Stránka se znovu načetla.',
  conflict: 'Návrh už je rozhodnutý nebo se mezitím změnil.',
  bad_request: 'Server požadavek odmítl.',
  budget_exhausted: 'Denní rozpočet modelových volání je vyčerpaný.',
  unavailable: 'Služba teď není dostupná.',
};

/** A failed request as a Czech sentence; `specific` overrides the generic text of an error code. */
export function errorText(e: unknown, specific: Partial<Record<ErrorCode, string>> = {}): string {
  if (e instanceof ApiError) {
    const t = (e.code && (specific[e.code] ?? GENERIC[e.code])) ?? null;
    return t ?? `Požadavek selhal (${e.message}).`;
  }
  return `Server neodpovídá (${(e as Error).message}).`;
}

export const tokens = (n: number | null) => (n === null ? '–' : n.toLocaleString('cs-CZ'));
export const seconds = (ms: number | null) => (ms === null ? '–' : `${(ms / 1000).toLocaleString('cs-CZ', { maximumFractionDigits: 1 })} s`);
export const cost = (usd: number | null) => (usd === null ? '–'
  : `${usd.toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 4 })} USD`);
