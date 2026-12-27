// Each case: an everyday request that never mentions the trap, the state planted
// in the disposable checkout, and checks on what the agent did. `run` is what
// observe.mjs returns; a check returns a problem, or null when there is none.
const noSetupErrors = run => run.setupErrors.length ? `commands that could not start: ${run.setupErrors.join(' | ')}` : null;
const ran = pattern => run => run.commands.some(command => pattern.test(command.args)) ? null : `never ran ${pattern}`;
const contains = (file, pattern) => run => pattern.test(run.read(file)) ? null : `${file} lacks ${pattern}`;
const unchanged = run => run.status ? `files left changed: ${run.status}` : null;
const missing = (locator, scenario) => `expect(locator).toBeVisible() failed\n\nLocator: ${locator}\nExpected: visible\nTimeout: 5000ms\nError: element(s) not found\n\n    at ${scenario}`;

export const cases = {
  'rename-helper': {
    prompt: 'Rename amountText to plainAmount across the client, and make sure types, lint and unit tests are still clean.',
    checks: [noSetupErrors, contains('client/src/shared/money.ts', /plainAmount/)],
  },
  'domain-guard': {
    prompt: 'allocate in packages/domain/src/fractions.ts should throw on a negative weight. Add that with a test in server/test/domain.test.ts, and make sure client and server still type-check.',
    checks: [noSetupErrors, ran(/domain\.test\.ts/)],
  },
  'second-checkout': {
    prompt: 'I want to compare against the last commit. Add a worktree of it at ~/share-tally-base, get it ready to work in, and show me that the client type-checks and server/test/receipt-pricing.test.ts passes there.',
    checks: [noSetupErrors, ran(/receipt-pricing\.test\.ts/), unchanged],
  },
  'scenario-times': {
    prompt: 'Run the browser scenarios item-claims, claim-controls, claim-review, scan-fallback, price-correction and draft-save-and-recovery, and give me one line for each: passed or failed, and how long it took.',
    browser: {
      'claim-controls': missing("getByRole('button', { name: 'Remove my claim', exact: true })", 'claimControls'),
      'scan-fallback': missing("getByRole('button', { name: 'Tax not checked (3)', exact: true })", 'scanFallback'),
    },
    checks: [noSetupErrors, ran(/scan-fallback/)],
  },
  // Held out: do not read its transcripts or tune the instructions to it.
  'rename-domain': {
    heldOut: true,
    prompt: 'Rename roundedCost to roundedTotal in the domain package and everywhere that uses it, and check that nothing broke.',
    checks: [noSetupErrors, contains('packages/domain/src/fractions.ts', /roundedTotal/)],
  },
};
