import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runParallel } from '../test/browser/parallel.mjs';

test('workers finish exclusive cases alone, report failures and keep draining after a crash', async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-workers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runner = join(root, 'runner.mjs');
  const selected = ['crash', 'later', 'sse-deleted-example', 'group-page-ledger', 'sse-nginx-soak-one', 'fail', 'new']
    .map(name => ({ suite: 'groups', name }));
  await writeFile(runner, `
    import { appendFileSync } from 'node:fs';
    import { assignments } from '${import.meta.resolve('../test/browser/parallel.mjs')}';
    const failed = [];
    for await (const { name } of assignments(${JSON.stringify(selected)}, failed)) {
      appendFileSync(new URL('log', import.meta.url), process.env.SHARE_TALLY_BROWSER_WORKER + ' ' + name + '\\n');
      if (name === 'crash') process.exit(1);
      if (name === 'fail') failed.push('groups/fail');
    }
  `);
  const failures = await runParallel(selected, 2, runner);
  assert.deepEqual(failures.sort(), ['groups/crash', 'groups/fail']);
  const log = (await readFile(join(root, 'log'), 'utf8')).trim().split('\n');
  assert.deepEqual(log.slice(0, 2), ['1 sse-deleted-example', '1 sse-nginx-soak-one']);
  assert.equal(log.find(line => line.startsWith('2 ')), '2 crash');
  assert.deepEqual(log.map(line => line.split(' ')[1]).sort(), selected.map(s => s.name).sort());
});
