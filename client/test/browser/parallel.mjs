import { fork } from 'node:child_process';
import { once } from 'node:events';

// The nginx soaks measure real delivery times. Subscription and deletion races timed
// out under load in Drone. Run each alone before starting the pool.
const exclusive = name => name.startsWith('sse-nginx-soak-') || name.startsWith('sse-deleted-') || name === 'sse-initial-failure';

// Start the longest jobs early. Hints affect order only, never selection.
const long = [
  'group-page-ledger', 'claim-receipt-photo', 'sse-server-restart', 'shared-sse-renewal',
  'navigation-and-account-isolation', 'member-renames', 'item-claims', 'sse-token-background',
  'sse-token-deadline', 'sse-attempt-deadline', 'claim-review', 'desktop-claim-table', 'sse-candidate-recovery',
];
const priority = name => long.includes(name) ? long.indexOf(name) : long.length;
const label = scenario => `${scenario.suite}/${scenario.name}`;

export async function runParallel(selected, count, runner = new URL('./run.mjs', import.meta.url)) {
  const solo = selected.filter(s => exclusive(s.name));
  const queue = selected.filter(s => !exclusive(s.name)).sort((a, b) => priority(a.name) - priority(b.name));
  const children = new Set();
  const failed = [];
  let interrupted = false;
  function stop() {
    interrupted = true;
    for (const child of children) child.kill('SIGTERM');
  }

  // Keep each Vite cache and the process-wide crash handlers private to one
  // worker. Assign a new scenario only after the last one's disposal finished.
  async function drain(pending, slot) {
    while (!interrupted && pending.length) {
      let current = pending.shift();
      const child = fork(runner, ['--all'], {
        env: { ...process.env, SHARE_TALLY_BROWSER_WORKER: String(slot) },
      });
      children.add(child);
      child.on('error', error => { console.error(error); process.exitCode = 1; child.kill(); });
      child.on('message', result => {
        if (interrupted) return;
        if (result !== 'ready') {
          if (result !== 'passed') failed.push(label(current));
          current = pending.shift();
        }
        child.send(current ? label(current) : null);
      });
      const [code, signal] = await new Promise(resolve => child.once('close', (...args) => resolve(args)));
      children.delete(child);
      if (interrupted) return;
      if (current || code !== 0) {
        console.error(`Browser worker ${slot} exited unexpectedly (${signal ?? code}).`);
        if (current) failed.push(label(current));
        else process.exitCode = 1;
      }
    }
  }

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    await drain(solo, 1);
    await Promise.all(Array.from({ length: count }, (_, index) => drain(queue, index + 1)));
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  if (interrupted) process.exit(130);
  return failed;
}

// Each response acknowledges the previous assignment, including cleanup.
// A dead worker cannot cause an unreported scenario to count as a pass.
export async function* assignments(selected, failed) {
  let result = 'ready';
  while (true) {
    const next = once(process, 'message');
    process.send(result);
    const [name] = await next;
    if (name === null) return;
    yield selected.find(s => label(s) === name);
    result = failed.includes(name) ? 'failed' : 'passed';
  }
}
