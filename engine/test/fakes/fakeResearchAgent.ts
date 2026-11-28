import type { AgentRunOutcome, AgentRunRequest, ResearchAgentPort } from '../../src/research/agent.ts';

// Fake research agent (never the claude CLI, never the network). Each run takes the next scripted reply and writes a
// stream-json transcript like Claude Code does (init, tool uses, result with structured_output). `hold` keeps a run open
// until release() or an abort, so tests can observe 'running', cancel it, or check the concurrency limit.

export interface ScriptedRun {
  output?: unknown;                          // structured_output; default: a valid research/follow-up output
  totalCostUsd?: number | null;              // cumulative session cost (after --resume: including earlier requests)
  sinceLastCostUsd?: number;                 // model_usage_since_last_result, when the CLI reports it
  subtype?: string;                          // default 'success'
  noResult?: boolean;                        // the process ends without a result event
  exitCode?: number;
  spawnError?: string;
  hold?: boolean;
  tools?: string[];
  sessionId?: string;
}

export const researchOutput = (tag = 'R') => ({
  summary: `Souhrn ${tag}: nové poznatky z primárních zdrojů.\n\nDruhý odstavec.`,
  sources: [{ title: 'Oznámení', url: 'https://vendor.example/news', kind: 'linked', used_for: 'Datum vydání.' },
    { title: 'Škodlivý', url: 'javascript:alert(1)', kind: 'additional', used_for: 'Nic.' }],
  questions: [`Otázka ${tag}1?`, `Otázka ${tag}2?`, `Otázka ${tag}3?`],
  caveats: 'Číslo výrobce neověřeno.',
});
export const followupOutput = (tag = 'F') => ({
  answer: `Odpověď ${tag}.`,
  sources: [{ title: 'Dokumentace', url: 'https://docs.vendor.example/x', kind: 'additional', used_for: 'Postup.' }],
  questions: [`Další ${tag}1?`, `Další ${tag}2?`, `Další ${tag}3?`],
  caveats: '',
});

export class FakeResearchAgent implements ResearchAgentPort {
  readonly calls: AgentRunRequest[] = [];
  readonly script: ScriptedRun[] = [];
  available = true;
  #sessions = 0;
  #held = new Set<() => void>();

  push(...runs: ScriptedRun[]): this {
    this.script.push(...runs);
    return this;
  }

  get holding(): number {
    return this.#held.size;
  }

  release(): void {
    for (const r of [...this.#held]) r();
  }

  async version(): Promise<string | null> {
    return this.available ? '2.1.332 (Claude Code)' : null;
  }

  async run(r: AgentRunRequest): Promise<AgentRunOutcome> {
    this.calls.push(r);
    const s = this.script.shift() ?? {};
    if (s.spawnError) return { exitCode: null, spawnError: s.spawnError, timedOut: false, aborted: false, stderrTail: '' };
    const resume = r.args.includes('--resume') ? r.args[r.args.indexOf('--resume') + 1] : null;
    const sessionId = s.sessionId ?? resume ?? `sess-${++this.#sessions}`;
    const followup = r.args.join(' ').includes('"answer"');
    const out = (e: unknown) => r.onStdout(`${JSON.stringify(e)}\n`);
    out({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-5-5', claude_code_version: '2.1.332',
      tools: ['StructuredOutput', 'WebFetch', 'WebSearch'] });
    for (const tool of s.tools ?? ['WebSearch', 'WebFetch', 'WebFetch']) {
      out({ type: 'assistant', session_id: sessionId, message: { content: [{ type: 'tool_use', name: tool, input: {} }] } });
    }
    if (s.hold) {
      await new Promise<void>((resolve) => {
        const done = () => {
          this.#held.delete(done);
          resolve();
        };
        this.#held.add(done);
        r.signal.addEventListener('abort', done, { once: true });
      });
      if (r.signal.aborted) return { exitCode: null, spawnError: null, timedOut: false, aborted: true, stderrTail: '' };
    }
    if (!s.noResult) {
      out({ type: 'result', subtype: s.subtype ?? 'success', is_error: (s.subtype ?? 'success') !== 'success', session_id: sessionId,
        duration_ms: 61_000, duration_api_ms: 70_000, num_turns: 9, terminal_reason: 'completed',
        total_cost_usd: s.totalCostUsd === undefined ? 0.4 : s.totalCostUsd,
        ...(s.sinceLastCostUsd !== undefined ? { model_usage_since_last_result: { 'claude-sonnet-5-5': { costUSD: s.sinceLastCostUsd } } } : {}),
        modelUsage: { 'claude-sonnet-5-5': {}, 'claude-haiku-5-5': {} }, usage: { input_tokens: 10 }, permission_denials: [],
        structured_output: s.output === undefined ? (followup ? followupOutput() : researchOutput()) : s.output });
    }
    return { exitCode: s.exitCode ?? (s.noResult ? 1 : 0), spawnError: null, timedOut: false, aborted: false, stderrTail: '' };
  }
}
