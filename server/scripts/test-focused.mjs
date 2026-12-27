// Runs selected test files, for `pnpm test:focused`. Plain `node --test` exits 0
// when one of several files is missing or a name pattern matches no test.
import { existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { parseArgs } from 'node:util';
import { holdHeavyCheckLock } from '../../scripts/heavy-lock.mjs';

const { positionals: files, values } = parseArgs({
  allowPositionals: true,
  options: { 'test-name-pattern': { type: 'string', multiple: true } },
});
// Checked before queueing, so a typo does not cost a wait for the lock.
const missing = files.filter(file => !existsSync(file));
if (!files.length || missing.length) {
  console.error(missing.length ? `Test file not found: ${missing.join(', ')}`
    : 'Usage: pnpm test:focused [--test-name-pattern=<pattern>] test/<file>.test.ts ...');
  process.exit(1);
}

holdHeavyCheckLock();
const testNamePatterns = values['test-name-pattern'];
let matched = 0;
let passed = false;
const tests = run({
  files, testNamePatterns, timeout: 120_000, concurrency: 6, // as in `pnpm test`
  // In a file without a match, Node runs `after` before an async `before` finishes, so
  // whatever `before` started is never closed and the file would hang holding the lock.
  execArgv: ['--import=tsx', ...(testNamePatterns ? ['--test-force-exit'] : [])],
}).on('test:summary', ({ file, counts, success }) => {
  // The overall summary, which has no file, counts a file without a match as a passed test.
  if (file) matched += counts.tests;
  else passed = success;
});
await pipeline(tests.compose(spec), process.stdout);
if (passed && !matched) console.error('No test matched.');
process.exitCode = passed && matched ? 0 : 1;
