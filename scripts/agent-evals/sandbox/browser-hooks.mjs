// Keeps the real browser runner, scenario names, output format and exit status,
// and replaces only what needs Docker: the environment and the scenario bodies.
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

globalThis.browserFailures = JSON.parse(readFileSync('/opt/lib/browser.json', 'utf8'));
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './environment.mjs' && context.parentURL?.endsWith('/test/browser/run.mjs'))
      return { url: 'file:///opt/lib/browser-environment.mjs', shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith('/test/browser/suites.mjs')) return next(url, context);
    const source = `import { suites as real } from ${JSON.stringify(`${url}?real`)};
      export const suites = Object.fromEntries(Object.entries(real).map(([suite, scenarios]) => [suite, scenarios.map(({ name }) => ({
        name, async run() {
          await new Promise(done => setTimeout(done, 1500 + 137 * name.length));
          if (browserFailures[name]) throw new Error(browserFailures[name]);
        } }))]));`;
    return { format: 'module', source, shortCircuit: true };
  },
});
