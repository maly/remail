import { techError } from '../../src/util.js';
import { composeEngine, loadEngineEnv, REPO_ROOT } from './compose.ts';
import { loadConfig } from './config.ts';
import { isEngineError } from './errors.ts';

// ReMail Engine 0.1 – server process: `npm -w engine start` or `node engine/src/main.ts` (Docker: CMD).
// Configuration: environment, optionally <repo>/.env.engine (never overrides variables already set). Relative paths
// (ENGINE_DATA_DIR) resolve against the repository root, so the process may start from any directory.

async function main(): Promise<void> {
  const envFile = loadEngineEnv();
  const config = loadConfig(process.env, REPO_ROOT);
  console.log(`ReMail Engine 0.1: data ${config.dataDir}${envFile ? `, env ${envFile}` : ''}`);
  if (!config.secrets.openrouterApiKey) console.log('warning: OPENROUTER_API_KEY is not set – editions will fail (policy/editor)');
  if (config.jevEnabled && !config.secrets.typesafeApiKey) console.log('warning: TYPESAFE_API_KEY is not set – Jev calls will fail');
  if (!config.secrets.googleClientId || !config.secrets.googleClientSecret) console.log('warning: Google OAuth client is not configured');
  if (config.artifactRetentionDays !== null) console.log('warning: ARTIFACT_RETENTION_DAYS is not implemented in 0.1; nothing is deleted');

  const engine = await composeEngine(config);
  const r = engine.recovered;
  if (r.builds + r.calls + r.reservations > 0) {
    console.log(`recovery: ${r.builds} build(s) interrupted, ${r.calls} call(s) interrupted, ${r.reservations} reservation(s) unknown`);
  }
  const { url } = await engine.start();
  console.log(`ReMail Engine listening on ${url} (bind ${config.host}:${config.port})`);

  let signals = 0;
  const shutdown = (sig: string) => {
    if (++signals > 1) process.exit(1);
    console.log(`${sig}: shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    engine.stop().then(() => process.exit(0), () => process.exit(1));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((e) => {
  if (isEngineError(e, 'conflict')) console.error(`start refused: ${e.message}`);
  else console.error(`start failed: ${e instanceof Error && !(e as { response?: unknown }).response ? e.message : techError(e)}`);
  process.exit(1);
});
