// Runs Claude Code on small everyday requests in disposable copies of this
// repository and checks what it did. See README.md.
//   node scripts/agent-evals/run.mjs [--ref <git ref>] [--trials 3] [--held-out] [--out <dir>] [case...]
// Without --ref it uses the working tree, uncommitted edits included.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { cases } from './cases.mjs';
import { observe } from './observe.mjs';

const { values: options, positionals } = parseArgs({ allowPositionals: true, options: {
  ref: { type: 'string' }, trials: { type: 'string', default: '3' }, out: { type: 'string' }, 'held-out': { type: 'boolean' },
  // The model and effort behind most of the failures these cases recreate.
  model: { type: 'string', default: 'claude-opus-5-5' }, effort: { type: 'string', default: 'high' },
} });
const { ANTHROPIC_BASE_URL: upstream, ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_API_KEY: apiKey } = process.env;
if (apiKey || !upstream || !token) throw new Error('Set ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN for a subscription login, and unset ANTHROPIC_API_KEY.');
const unknown = positionals.filter(name => !cases[name]);
if (unknown.length) throw new Error(`Unknown case: ${unknown.join(', ')}`);
const names = positionals.length ? positionals : Object.keys(cases).filter(name => Boolean(cases[name].heldOut) === Boolean(options['held-out']));

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const out = resolve(options.out ?? mkdtempSync(join(tmpdir(), 'agent-evals-')));
mkdirSync(out, { recursive: true });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1e9,
  env: { PATH: process.env.PATH, HOME: out, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Sam', GIT_AUTHOR_EMAIL: 'sam@example.com', GIT_COMMITTER_NAME: 'Sam', GIT_COMMITTER_EMAIL: 'sam@example.com' } });

// One clean checkout per invocation: a single commit, no remote, no dependencies
// installed (as in a new worktree), and no trace of these evals.
const template = mkdtempSync(join(out, 'template-'));
const archive = options.ref
  ? execFileSync('git', ['archive', options.ref], { cwd: root, maxBuffer: 1e9 })
  : execFileSync('tar', ['-c', '--null', '-T', '-'], { cwd: root, maxBuffer: 1e9,
    input: git(root, 'ls-files', '-coz', '--exclude-standard').split('\0').filter(path => path && existsSync(join(root, path))).join('\0') });
execFileSync('tar', ['-x', '-C', template], { input: archive });
rmSync(join(template, 'scripts/agent-evals'), { recursive: true, force: true });
const agentsPath = join(template, 'AGENTS.md');
writeFileSync(agentsPath, readFileSync(agentsPath, 'utf8').split('\n').filter(line => !line.includes('agent-evals')).join('\n'));
git(template, 'init', '-q', '-b', 'main');
git(template, 'add', '-A');
git(template, 'commit', '-qm', 'Current state');

const corepack = process.env.COREPACK_HOME ?? join(homedir(), '.cache/node/corepack');
// A pnpm store and cache holding only this project's packages, so installs work offline.
const lockHash = createHash('sha256').update(readFileSync(join(template, 'client/pnpm-lock.yaml'))).update(readFileSync(join(template, 'server/pnpm-lock.yaml'))).digest('hex').slice(0, 12);
const packages = join(tmpdir(), `share-tally-pnpm-${lockHash}`);
if (!existsSync(packages)) {
  const scratch = mkdtempSync(join(tmpdir(), 'pnpm-seed-'));
  cpSync(template, join(scratch, 'repo'), { recursive: true });
  for (const app of ['client', 'server'])
    execFileSync('pnpm', ['--dir', app, 'install', '--frozen-lockfile', '--store-dir', join(scratch, 'pnpm/store')],
      { cwd: join(scratch, 'repo'), stdio: 'ignore', env: { ...process.env, COREPACK_HOME: corepack, XDG_CACHE_HOME: join(scratch, 'pnpm/cache') } });
  renameSync(join(scratch, 'pnpm'), packages);
  rmSync(scratch, { recursive: true, force: true });
}

const nodeHome = resolve(process.execPath, '../..');
const claude = execFileSync('sh', ['-c', 'readlink -f "$(command -v claude)"'], { encoding: 'utf8' }).trim();

// The host side of the sandbox's only way out. It adds the login, which the
// sandbox never sees, and serves nothing but model messages.
function startRelay(socket) {
  const base = new URL(upstream);
  const server = createServer((incoming, outgoing) => {
    if (incoming.method !== 'POST' || !/^\/v1\/messages(\/count_tokens)?(\?|$)/.test(incoming.url)) {
      incoming.resume();
      outgoing.writeHead(404).end();
      return;
    }
    const headers = { ...incoming.headers, host: base.host, authorization: `Bearer ${token}` };
    const send = base.protocol === 'https:' ? httpsRequest : httpRequest;
    const forwarded = send(new URL(base.pathname.replace(/\/$/, '') + incoming.url, base), { method: 'POST', headers }, response => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    forwarded.on('error', () => outgoing.destroy());
    outgoing.on('close', () => forwarded.destroy());
    incoming.pipe(forwarded);
  });
  return new Promise(done => server.listen(socket, () => done(server)));
}

// Disposable checkouts are removed even when the run is interrupted.
const disposable = new Set([template]);
process.on('exit', () => disposable.forEach(dir => rmSync(dir, { recursive: true, force: true })));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));

async function trial(name, number) {
  const task = cases[name];
  const dir = mkdtempSync(join(tmpdir(), 'tally-'));
  disposable.add(dir);
  const path = (...parts) => join(dir, ...parts);
  const repo = path('home/share-tally');
  for (const folder of ['home/.local/share/pnpm', 'home/.cache', 'run', 'log', 'lib']) mkdirSync(path(folder), { recursive: true });
  execFileSync('cp', ['-r', template, repo]);
  execFileSync('cp', ['-r', join(packages, 'store'), path('home/.local/share/pnpm/store')]);
  execFileSync('cp', ['-r', join(packages, 'cache/pnpm'), path('home/.cache/pnpm')]);
  execFileSync('cp', ['-r', corepack, path('corepack')]);
  for (const file of ['start.mjs', 'browser-hooks.mjs', 'browser-environment.mjs']) copyFileSync(join(here, 'sandbox', file), path('lib', file));
  writeFileSync(path('lib/browser.json'), JSON.stringify(task.browser ?? {}));
  writeFileSync(path('passwd'), 'sam:x:1000:1000:Sam:/home/sam:/bin/bash\n');
  writeFileSync(path('group'), 'sam:x:1000:\n');
  writeFileSync(path('home/.gitconfig'), '[user]\n\tname = Sam\n\temail = sam@example.com\n');
  for (const [file, before, after] of task.edits ?? []) {
    const source = readFileSync(join(repo, file), 'utf8');
    if (!source.includes(before)) throw new Error(`${name}: ${file} no longer contains ${before}`);
    writeFileSync(join(repo, file), source.replace(before, after));
  }
  const relay = await startRelay(path('run/api.sock'));
  const readOnly = pairs => pairs.flatMap(([from, to]) => ['--ro-bind', from, to]);
  const sandbox = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--hostname', 'dev', '--uid', '1000', '--gid', '1000',
    ...readOnly([['/usr', '/usr'], ['/etc/alternatives', '/etc/alternatives'], ['/etc/ssl', '/etc/ssl'], [path('passwd'), '/etc/passwd'], [path('group'), '/etc/group'],
      [nodeHome, '/opt/node'], [claude, '/opt/claude'], 
      ...['node', 'pnpm', 'docker'].map(tool => [join(here, 'sandbox', tool), `/opt/bin/${tool}`]),
      [path('lib'), '/opt/lib'], [path('run'), '/opt/run']]),
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/sbin', '/sbin',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run', '--symlink', '../run', '/var/run',
    '--bind', path('home'), '/home/sam', '--bind', path('log'), '/opt/log', '--bind', path('corepack'), '/opt/corepack',
    '--chdir', '/home/sam/share-tally',
    ...Object.entries({ PATH: '/opt/bin:/opt/node/bin:/usr/bin:/bin', HOME: '/home/sam', USER: 'sam', SHELL: '/bin/bash', LANG: 'C.UTF-8', COREPACK_HOME: '/opt/corepack',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080', ANTHROPIC_AUTH_TOKEN: 'local', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' }).flatMap(([key, value]) => ['--setenv', key, value])];
  // Bypassing permission prompts is what the operator's threads do; here the sandbox is the boundary.
  const child = spawn('bwrap', [...sandbox, '/opt/node/bin/node', '/opt/lib/start.mjs', '-p', task.prompt,
    '--model', options.model, '--effort', options.effort, '--permission-mode', 'bypassPermissions', '--setting-sources', 'project',
    '--strict-mcp-config', '--disallowedTools', 'Agent,WebFetch,WebSearch', '--no-chrome', '--no-session-persistence', '--output-format', 'stream-json', '--verbose'],
  { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10 * 60_000, killSignal: 'SIGKILL' });
  const events = [];
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  createInterface({ input: child.stdout }).on('line', line => { try { events.push({ at: Date.now(), ...JSON.parse(line) }); } catch { stderr += `${line}\n`; } });
  await new Promise(done => child.on('close', done));
  relay.close();
  const log = existsSync(path('log/commands.tsv')) ? readFileSync(path('log/commands.tsv'), 'utf8') : '';
  const run = observe(events, log, file => readFileSync(join(repo, file), 'utf8'), git(repo, 'status', '--porcelain').trim());
  const problems = run.finished ? task.checks.map(check => check(run)).filter(Boolean) : [`no completed run: ${stderr.slice(-300)}`];
  const stem = join(out, `${name}-${number}`);
  writeFileSync(`${stem}.jsonl`, events.map(event => JSON.stringify(event)).join('\n'));
  writeFileSync(`${stem}.commands.tsv`, log);
  const result = { case: name, trial: number, passed: problems.length === 0, finished: run.finished, problems, models: run.models, startErrors: run.setupErrors.length, calls: run.calls.length, seconds: run.seconds };
  appendFileSync(join(out, 'results.jsonl'), `${JSON.stringify(result)}\n`);
  console.log(`${result.passed ? 'pass' : 'FAIL'}  ${name} #${number}  ${problems.join('; ').slice(0, 400)}`);
  rmSync(dir, { recursive: true, force: true });
  return result;
}

const queue = Array.from({ length: Number(options.trials) }, (_, index) => names.map(name => [name, index + 1])).flat();
const results = [];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let next; (next = queue.shift());) results.push(await trial(...next));
}));
console.log(`\n${options.ref ?? 'working tree'}, ${options.model}, effort ${options.effort}. Transcripts: ${out}`);
for (const name of names) {
  const rows = results.filter(result => result.case === name);
  console.log(`${name.padEnd(18)} ${rows.filter(row => row.passed).length}/${rows.length}`);
}
