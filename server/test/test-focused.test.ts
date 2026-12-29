import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('test:focused fails for a missing file, no match or a failing test, and passes a real match', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'share-tally-focused-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'sample.test.ts');
  // Like the API tests, `before` opens something that only `after` closes.
  await writeFile(file, `import { after, before, test } from 'node:test';
    import { setTimeout as delay } from 'node:timers/promises';
    let open: NodeJS.Timeout;
    before(async () => { await delay(50); open = setInterval(() => {}, 1000); });
    after(() => clearInterval(open));
    test('good', () => {});
    test('broken', () => { throw new Error('deliberate failure'); });`);
  const focused = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['scripts/test-focused.mjs', ...args], {
      encoding: 'utf8', timeout: 20_000,
      // An independent test runner that never queues, even when this file runs without the lock.
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, SHARE_TALLY_HEAVY_LOCK_HELD: '1' },
    });
    return { status, output: stdout + stderr };
  };
  const expected: [args: string[], status: number, output: RegExp][] = [
    [['--test-name-pattern=good', file], 0, /✔ good/],
    [[file], 1, /deliberate failure/],
    [['--test-name-pattern=typo', file], 1, /No test matched/],
    [[file, join(directory, 'missing.test.ts')], 1, /Test file not found: .*missing\.test\.ts/],
    [[], 1, /Usage/],
  ];
  for (const [args, status, output] of expected) {
    const result = focused(...args);
    assert.equal(result.status, status, result.output);
    assert.match(result.output, output);
  }
});
