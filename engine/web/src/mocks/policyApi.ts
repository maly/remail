// The policy part of the `Api` interface over the stateful mock (tests): the same errors as the HTTP client (ApiError).
import { vi } from 'vitest';
import { ApiError, type Api } from '../api';
import { createPolicyMock, MockPolicyError, type PolicyMock } from './policy';

type PolicyKeys = 'policy' | 'policyVersion' | 'revertVersion' | 'analyzePolicy' | 'acceptProposal' | 'unacceptProposal' | 'rejectProposal'
  | 'rebaseProposal' | 'editProposal' | 'applyProposals' | 'confirmNoChange' | 'reopenFeedback';

const wrap = <A extends unknown[], R>(fn: (...a: A) => R) => vi.fn(async (...a: A): Promise<R> => {
  try {
    return structuredClone(fn(...a));
  } catch (e) {
    if (e instanceof MockPolicyError) throw new ApiError(e.status, e.message, e.code);
    throw e;
  }
});

export function policyApi(mock: PolicyMock = createPolicyMock()) {
  const api = {
    policy: wrap(() => mock.overview()),
    policyVersion: wrap((id: number) => mock.version(id)),
    revertVersion: wrap((id: number) => mock.revert(id)),
    analyzePolicy: wrap(() => mock.analyze()),
    acceptProposal: wrap((id: number) => mock.accept(id)),
    unacceptProposal: wrap((id: number) => mock.unaccept(id)),
    rejectProposal: wrap((id: number, reason?: string) => mock.reject(id, reason)),
    rebaseProposal: wrap((id: number) => mock.rebase(id)),
    editProposal: wrap((id: number, text: string) => mock.edit(id, text)),
    applyProposals: wrap((ids: number[]) => mock.apply(ids)),
    confirmNoChange: wrap((id: number) => mock.confirmNoChange(id)),
    reopenFeedback: wrap((id: number) => mock.reopen(id)),
  } satisfies Record<PolicyKeys, unknown>;
  return { api: api as typeof api & Pick<Api, PolicyKeys>, mock };
}
