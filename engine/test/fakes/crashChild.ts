// Child process of crash.test.ts: runs one real build over a data dir and kills itself (SIGKILL, no cleanup)
// inside the publication transaction, after UPDATE messages and before COMMIT. Never touches the network.
import { A, B, at, createEnv, edition, item } from '../harness.ts';

const dir = process.argv[2];
if (!dir) throw new Error('usage: crashChild.ts <dir>');
const env = createEnv(dir, { hooks: { inTx: () => { process.kill(process.pid, 'SIGKILL'); } } });
env.deliver(A, { id: 'a1', internalDate: at('2026-11-26T05:00:00Z') });
env.deliver(B, { id: 'b1', internalDate: at('2026-11-26T06:00:00Z') });
env.or.push({ content: edition({ dalsi: [item('Obě', ['#1', '#2'])] }) });
env.s.builds.trigger('adhoc');
await env.s.builds.whenIdle();
process.stdout.write('NOT KILLED\n');
