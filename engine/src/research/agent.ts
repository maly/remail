import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// The research agent (V0.2 "Zjisti víc"): Claude Code CLI in headless mode (`claude -p`) over the existing OAuth login,
// exactly as verified in experiments/zjisti-vic (run r1). One process per request; the prompt goes through stdin, the
// structured output comes back in the final `result` event of the stream-json output. A follow-up continues the same
// session with --resume <session id>.
//
// Isolation (verified by the experiment): an empty working directory per research, --safe-mode (no CLAUDE.md, memory,
// skills, plugins, hooks, MCP), --strict-mcp-config, --disable-slash-commands, only the WebSearch and WebFetch tools,
// every other permission denied without prompting, our own system prompt. On top of the experiment the process gets an
// allow-listed environment only: the engine's keys (.env.engine) never reach it, and ANTHROPIC_API_KEY is not passed so
// the CLI keeps using the OAuth login.

export const RESEARCH_PROMPT_FILE = 'research.system.v1.md';
export const RESEARCH_PROMPT_VERSION = 'research.system.v1';
export const RESEARCH_SYSTEM_PROMPT = readFileSync(new URL(`./${RESEARCH_PROMPT_FILE}`, import.meta.url), 'utf8');
export const RESEARCH_PROMPT_SHA256 = createHash('sha256').update(RESEARCH_SYSTEM_PROMPT).digest('hex');
export const ALLOWED_TOOLS = ['WebSearch', 'WebFetch'] as const;
// The agent runs on the engine's host: WebFetch must never reach the engine API or other local/private services
// (prompt injection from a newsletter or a web page). Deny rules win over the allow list.
export const DENIED_FETCH = ['localhost', '127.0.0.1', '[::1]', '0.0.0.0', 'host.docker.internal', '*.local', '*.localhost', '*.internal',
  '*.lan', '*.home.arpa', '10.*', '192.168.*', '172.16.*', '172.17.*', '172.18.*', '172.19.*', '172.2*', '172.30.*', '172.31.*', '169.254.*']
  .map((d) => `WebFetch(domain:${d})`);

const SOURCE = {
  type: 'object', additionalProperties: false, required: ['title', 'url', 'kind', 'used_for'],
  properties: { title: { type: 'string' }, url: { type: 'string' }, kind: { type: 'string', enum: ['linked', 'additional'] }, used_for: { type: 'string' } },
} as const;
const QUESTIONS = { type: 'array', minItems: 3, maxItems: 3, items: { type: 'string' } } as const;

export const RESEARCH_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['summary', 'sources', 'questions', 'caveats'],
  properties: { summary: { type: 'string' }, sources: { type: 'array', minItems: 1, items: SOURCE }, questions: QUESTIONS, caveats: { type: 'string' } },
} as const;
// Extended against the experiment (zadání §3): every follow-up answer brings three new suggested questions.
export const FOLLOWUP_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['answer', 'sources', 'questions', 'caveats'],
  properties: { answer: { type: 'string' }, sources: { type: 'array', items: SOURCE }, questions: QUESTIONS, caveats: { type: 'string' } },
} as const;

export interface AgentArgs { model: string; maxBudgetUsd: number; kind: 'research' | 'followup'; resume: string | null }

export function claudeArgs(a: AgentArgs): string[] {
  const schema = a.kind === 'research' ? RESEARCH_SCHEMA : FOLLOWUP_SCHEMA;
  const args = [
    '-p', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands',
    '--tools', ALLOWED_TOOLS.join(','), '--allowedTools', ALLOWED_TOOLS.join(','),
    '--disallowedTools', DENIED_FETCH.join(','),
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--system-prompt', RESEARCH_SYSTEM_PROMPT, '--model', a.model, '--max-budget-usd', a.maxBudgetUsd.toFixed(2),
    '--output-format', 'stream-json', '--verbose', '--json-schema', JSON.stringify(schema),
  ];
  if (a.resume) args.push('--resume', a.resume);
  return args;
}

// Environment of the agent process: only what the CLI needs to run and find its OAuth login. Names are matched
// case-insensitively (Windows). Never the engine's secrets, never ANTHROPIC_* keys.
const ENV_ALLOW = new Set([
  'path', 'pathext', 'systemroot', 'windir', 'comspec', 'systemdrive', 'temp', 'tmp', 'tmpdir', 'home', 'userprofile',
  'homedrive', 'homepath', 'appdata', 'localappdata', 'programdata', 'programfiles', 'programfiles(x86)', 'programw6432',
  'commonprogramfiles', 'username', 'user', 'logname', 'lang', 'lc_all', 'lc_ctype', 'tz', 'shell', 'os',
  'number_of_processors', 'processor_architecture', 'xdg_config_home', 'xdg_data_home', 'xdg_runtime_dir',
  'claude_config_dir', 'https_proxy', 'http_proxy', 'no_proxy', 'node_extra_ca_certs', 'ssl_cert_file',
]);

export function agentEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && ENV_ALLOW.has(k.toLowerCase())) out[k] = v;
  return out;
}

// Where Claude Code keeps the session of a working directory: <config dir>/projects/<cwd with every character other
// than [A-Za-z0-9] replaced by '-'> (verified on the experiment's sessions).
export function claudeConfigDir(configured: string | null, env: NodeJS.ProcessEnv = process.env): string {
  return configured ?? env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
}
export const sessionProjectDir = (configDir: string, cwd: string): string => join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));

// ── the port: one CLI invocation ──

export interface AgentRunRequest {
  args: string[];
  cwd: string;
  stdin: string;
  signal: AbortSignal;
  timeoutMs: number;
  onStdout(chunk: string): void;           // raw stream-json, recorded as an artifact
}
export interface AgentRunOutcome {
  exitCode: number | null;
  spawnError: string | null;               // technical code (ENOENT …)
  timedOut: boolean;
  aborted: boolean;
  stderrTail: string;                      // last 4 kB, only into the request artifact
}
export interface ResearchAgentPort {
  run(r: AgentRunRequest): Promise<AgentRunOutcome>;
  version(): Promise<string | null>;       // `claude --version`; null = the CLI is not available
}

export function createClaudeAgent(o: { bin: string; env?: NodeJS.ProcessEnv }): ResearchAgentPort {
  const env = () => agentEnv(o.env ?? process.env);
  return {
    run(r) {
      return new Promise((resolve) => {
        let stderr = '';
        let timedOut = false;
        let settled = false;
        const done = (x: AgentRunOutcome) => {
          if (settled) return;
          settled = true;
          resolve(x);
        };
        if (r.signal.aborted) {
          done({ exitCode: null, spawnError: null, timedOut: false, aborted: true, stderrTail: '' });
          return;
        }
        const child = spawn(o.bin, r.args, { cwd: r.cwd, env: env(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        // Windows: TerminateProcess would leave descendants holding the pipes; taskkill /T ends the whole tree.
        const kill = () => {
          if (process.platform === 'win32' && child.pid) {
            try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); return; } catch { /* fall back */ }
          }
          try { child.kill(); } catch { /* already gone */ }
        };
        const timer = setTimeout(() => { timedOut = true; kill(); }, r.timeoutMs);
        const onAbort = () => kill();
        r.signal.addEventListener('abort', onAbort, { once: true });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (d: string) => r.onStdout(d));
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (d: string) => { stderr = (stderr + d).slice(-4000); });
        child.stdin.on('error', () => { /* the process may exit before reading stdin */ });
        child.on('error', (e: NodeJS.ErrnoException) => {
          clearTimeout(timer);
          r.signal.removeEventListener('abort', onAbort);
          done({ exitCode: null, spawnError: e.code ?? 'spawn_failed', timedOut, aborted: r.signal.aborted, stderrTail: stderr });
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          r.signal.removeEventListener('abort', onAbort);
          done({ exitCode: code, spawnError: null, timedOut, aborted: r.signal.aborted, stderrTail: stderr });
        });
        child.stdin.end(r.stdin);
      });
    },

    version() {
      return new Promise((resolve) => {
        let out = '';
        let child;
        try {
          child = spawn(o.bin, ['--version'], { env: env(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        } catch {
          resolve(null);
          return;
        }
        const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } resolve(null); }, 15_000);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (d: string) => { out += d; });
        child.on('error', () => { clearTimeout(timer); resolve(null); });
        child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 && out.trim() ? out.trim().slice(0, 100) : null); });
      });
    },
  };
}

// ── parsing the stream-json output ──

export interface ParsedRun {
  sessionId: string | null;
  model: string | null;                    // from the init event (e.g. claude-sonnet-5-5)
  cliVersion: string | null;
  result: {
    subtype: string | null; isError: boolean; terminalReason: string | null;
    durationMs: number | null; durationApiMs: number | null; numTurns: number | null;
    totalCostUsd: number | null;           // cumulative for the whole session after --resume
    sinceLastCostUsd: number | null;       // this invocation only (model_usage_since_last_result), when reported
    models: string[]; usage: unknown; permissionDenials: number | null;
    output: unknown;
  } | null;
  tools: Record<string, number>;           // tool_use counts by tool name
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

export function parseStream(text: string): ParsedRun {
  const out: ParsedRun = { sessionId: null, model: null, cliVersion: null, result: null, tools: {} };
  for (const line of text.split('\n')) {
    const l = line.trim();
    if (!l.startsWith('{')) continue;
    let e: Record<string, unknown>;
    try { e = JSON.parse(l) as Record<string, unknown>; } catch { continue; }
    if (!out.sessionId && typeof e.session_id === 'string') out.sessionId = e.session_id;
    if (e.type === 'system' && e.subtype === 'init') {
      out.model = strOrNull(e.model) ?? out.model;
      out.cliVersion = strOrNull(e.claude_code_version) ?? out.cliVersion;
    } else if (e.type === 'assistant') {
      const content = (e.message as { content?: unknown } | undefined)?.content;
      if (Array.isArray(content)) {
        for (const c of content as Array<{ type?: unknown; name?: unknown }>) {
          if (c.type === 'tool_use' && typeof c.name === 'string') out.tools[c.name] = (out.tools[c.name] ?? 0) + 1;
        }
      }
    } else if (e.type === 'result') {
      const since = e.model_usage_since_last_result as Record<string, { costUSD?: unknown }> | undefined;
      const sinceCosts = since && typeof since === 'object' ? Object.values(since).map((m) => num(m?.costUSD)) : [];
      out.result = {
        subtype: strOrNull(e.subtype), isError: e.is_error === true, terminalReason: strOrNull(e.terminal_reason),
        durationMs: num(e.duration_ms), durationApiMs: num(e.duration_api_ms), numTurns: num(e.num_turns),
        totalCostUsd: num(e.total_cost_usd),
        sinceLastCostUsd: sinceCosts.length > 0 && sinceCosts.every((c) => c !== null) ? sinceCosts.reduce<number>((a, c) => a + c!, 0) : null,
        models: Object.keys((e.modelUsage as object | undefined) ?? {}),
        usage: e.usage ?? null,
        permissionDenials: Array.isArray(e.permission_denials) ? e.permission_denials.length : null,
        output: e.structured_output ?? null,
      };
      if (typeof e.session_id === 'string') out.sessionId = e.session_id;
    }
  }
  return out;
}
