import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Use the invoking app's compiler, including TypeScript's native compiler. From
// any other folder, such as the repository root, use whichever app is installed.
const app = name => fileURLToPath(new URL(`../${name}/package.json`, import.meta.url));
const metadataPath = [resolve('package.json'), app('client'), app('server')].map(from => {
  try { return createRequire(from).resolve('typescript/package.json'); } catch { return undefined; }
}).find(Boolean);
if (!metadataPath) {
  console.error('build-domain: dependencies are not installed. Run `pnpm --dir client install --frozen-lockfile` and `pnpm --dir server install --frozen-lockfile`.');
  process.exit(1);
}
const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
const compiler = resolve(dirname(metadataPath), metadata.bin.tsc);
const config = fileURLToPath(new URL('../packages/domain/tsconfig.json', import.meta.url));
const result = spawnSync(process.execPath, [compiler, '-p', config], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
