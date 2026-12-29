import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const skippableScript = fileURLToPath(new URL('./browser-gate-skippable.sh', import.meta.url))
const passedScript = fileURLToPath(new URL('./browser-gate-passed.sh', import.meta.url))
const gitIdentity = ['-c', 'user.name=Gate test', '-c', 'user.email=gate@example.invalid']

function git(cwd, ...args) {
  return execFileSync('git', [...gitIdentity, '-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

async function commitFiles(cwd, paths) {
  for (const path of paths) {
    await mkdir(dirname(join(cwd, path)), { recursive: true })
    await writeFile(join(cwd, path), `${path} ${Math.random()}\n`)
  }
  git(cwd, 'add', '--all')
  git(cwd, 'commit', '-q', '-m', `Change ${paths.join(', ')}`)
}

// A remote with main, and a clone on a feature branch, as Drone checks it out.
async function branchClone(t, { branch = 'feature', cloneArgs = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'share-tally-gate-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remote = join(root, 'remote')
  execFileSync('git', ['init', '-q', '--initial-branch=main', remote])
  await commitFiles(remote, ['client/src/main.ts', 'docs/operations.md', 'README.md'])
  await commitFiles(remote, ['server/src/index.ts'])
  const clone = join(root, 'clone')
  execFileSync('git', ['clone', '-q', ...cloneArgs, `file://${remote}`, clone])
  git(clone, 'switch', '-q', '-c', branch)
  const passes = join(root, 'passes')
  await mkdir(passes)
  return { remote, clone, passes }
}

// An omitted `passes` leaves BROWSER_GATE_PASSES unset, whatever this process inherited.
function runScript(script, clone, branch, passes) {
  return spawnSync('sh', [script], {
    cwd: clone,
    env: { ...process.env, DRONE_BRANCH: branch, BROWSER_GATE_PASSES: passes },
    encoding: 'utf8',
  })
}

function decide(clone, branch = 'feature', passes) {
  const result = runScript(skippableScript, clone, branch, passes)
  // Git's own errors may precede the decision; the reason is the last line.
  return { decision: result.status === 0 ? 'skip' : 'run', reason: result.stderr.trim().split('\n').at(-1) }
}

test('a branch that changes only documentation skips the browser gate', async (t) => {
  const { clone } = await branchClone(t)
  await commitFiles(clone, ['docs/operations.md', 'research/notes.txt', 'README.md', 'client/README.md'])
  assert.deepEqual(decide(clone), {
    decision: 'skip',
    reason: 'BROWSER GATE SKIPPED: nothing outside documentation changed since main.',
  })
})

for (const path of ['client/src/main.ts', 'server/src/index.ts', 'Dockerfile', 'deploy/browser-check.sh', '.drone.yml', 'packages/domain/src/index.ts']) {
  test(`a branch that changes ${path} runs the browser gate`, async (t) => {
    const { clone } = await branchClone(t)
    await commitFiles(clone, ['docs/operations.md', path])
    assert.deepEqual(decide(clone), { decision: 'run', reason: `Browser gate runs: changes outside documentation, such as ${path}.` })
  })
}

test('moving a documentation file into the client runs the browser gate', async (t) => {
  const { clone } = await branchClone(t)
  git(clone, 'mv', 'docs/operations.md', 'client/src/operations.md.ts')
  git(clone, 'commit', '-q', '-m', 'Move')
  assert.equal(decide(clone).decision, 'run')
})

function recordPass(clone, passes) {
  const result = runScript(passedScript, clone, 'feature', passes)
  assert.equal(result.status, 0, result.stderr)
  return result.stderr
}

function mergeFeature(clone) {
  git(clone, 'switch', '-q', 'main')
  git(clone, 'pull', '-q', '--ff-only')
  git(clone, 'merge', '-q', '--no-ff', '-m', 'Merge feature', 'feature')
}

function treeOf(clone) {
  return git(clone, 'rev-parse', 'HEAD^{tree}')
}

test('main without a recorded pass runs the browser gate, even for documentation', async (t) => {
  const { clone, passes } = await branchClone(t)
  await commitFiles(clone, ['docs/operations.md'])
  mergeFeature(clone)
  assert.deepEqual(decide(clone, 'main', passes), {
    decision: 'run',
    reason: `Browser gate runs: no recorded pass for tree ${treeOf(clone)}.`,
  })
})

test('main skips the browser gate after merging an up-to-date branch that passed it', async (t) => {
  const { clone, passes } = await branchClone(t)
  await commitFiles(clone, ['client/src/main.ts'])
  recordPass(clone, passes)
  mergeFeature(clone)
  assert.deepEqual(decide(clone, 'main', passes), {
    decision: 'skip',
    reason: `BROWSER GATE SKIPPED: tree ${treeOf(clone)} already passed it.`,
  })
})

test('main runs the browser gate when it moved on before merging a branch that passed it', async (t) => {
  const { remote, clone, passes } = await branchClone(t)
  await commitFiles(clone, ['client/src/main.ts'])
  recordPass(clone, passes)
  await commitFiles(remote, ['server/src/index.ts'])
  mergeFeature(clone)
  assert.deepEqual(decide(clone, 'main', passes), {
    decision: 'run',
    reason: `Browser gate runs: no recorded pass for tree ${treeOf(clone)}.`,
  })
})

test('main stops trusting a recorded pass after 30 days', async (t) => {
  const { clone, passes } = await branchClone(t)
  await commitFiles(clone, ['client/src/main.ts'])
  recordPass(clone, passes)
  mergeFeature(clone)
  const passedDaysAgo = async (days) => {
    const time = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
    await utimes(join(passes, treeOf(clone)), time, time)
  }
  await passedDaysAgo(29)
  assert.equal(decide(clone, 'main', passes).decision, 'skip')
  await passedDaysAgo(31)
  assert.deepEqual(decide(clone, 'main', passes), {
    decision: 'run',
    reason: `Browser gate runs: the recorded pass for tree ${treeOf(clone)} has expired.`,
  })
})

test('main without BROWSER_GATE_PASSES runs the browser gate', async (t) => {
  const { clone, passes } = await branchClone(t)
  await commitFiles(clone, ['client/src/main.ts'])
  recordPass(clone, passes)
  mergeFeature(clone)
  assert.deepEqual(decide(clone, 'main'), { decision: 'run', reason: 'Browser gate runs: BROWSER_GATE_PASSES is not set.' })
})

test('main with an unreadable source tree runs the browser gate', async (t) => {
  const { clone, passes } = await branchClone(t)
  recordPass(clone, passes)
  git(clone, 'switch', '-q', '--orphan', 'no-commits')
  assert.deepEqual(decide(clone, 'main', passes), { decision: 'run', reason: 'Browser gate runs: could not read the source tree.' })
})

test('a branch whose source already passed still runs the browser gate', async (t) => {
  const { clone, passes } = await branchClone(t)
  await commitFiles(clone, ['client/src/main.ts'])
  recordPass(clone, passes)
  assert.equal(decide(clone, 'feature', passes).decision, 'run')
})

test('a pass that cannot be recorded warns without failing the build', async (t) => {
  const { clone, passes } = await branchClone(t)
  assert.match(recordPass(clone, join(passes, 'missing')), /WARNING: could not record the browser gate pass/)
})

test('main under a full ref name runs the browser gate, even for documentation', async (t) => {
  const { remote, clone } = await branchClone(t)
  await commitFiles(remote, ['docs/operations.md'])
  git(clone, 'switch', '-q', 'main')
  git(clone, 'pull', '-q', '--ff-only')
  assert.deepEqual(decide(clone, 'refs/heads/main'), { decision: 'run', reason: 'Browser gate runs: no commits beyond main.' })
})

test('a new branch with no commits beyond main runs the browser gate', async (t) => {
  const { clone } = await branchClone(t)
  assert.deepEqual(decide(clone), { decision: 'run', reason: 'Browser gate runs: no commits beyond main.' })
})

test('changes that reached main after the branch left it do not count', async (t) => {
  const { remote, clone } = await branchClone(t)
  await commitFiles(remote, ['client/src/main.ts'])
  await commitFiles(clone, ['docs/operations.md'])
  assert.equal(decide(clone).decision, 'skip')
})

test('a missing main branch runs the browser gate', async (t) => {
  const { remote, clone } = await branchClone(t)
  await commitFiles(clone, ['docs/operations.md'])
  git(remote, 'branch', '-q', '-m', 'main', 'trunk')
  assert.deepEqual(decide(clone), { decision: 'run', reason: 'Browser gate runs: could not fetch main.' })
})

test('a missing origin remote runs the browser gate', async (t) => {
  const { clone } = await branchClone(t)
  await commitFiles(clone, ['docs/operations.md'])
  git(clone, 'remote', 'remove', 'origin')
  assert.equal(decide(clone).decision, 'run')
})

test('a branch with no history in common with main runs the browser gate', async (t) => {
  const { clone } = await branchClone(t)
  git(clone, 'switch', '-q', '--orphan', 'feature-orphan')
  await commitFiles(clone, ['docs/operations.md'])
  assert.deepEqual(decide(clone, 'feature-orphan'), { decision: 'run', reason: 'Browser gate runs: no merge base with main.' })
})

test('a shallow clone runs the browser gate', async (t) => {
  const { clone } = await branchClone(t, { cloneArgs: ['--depth=1'] })
  await commitFiles(clone, ['docs/operations.md'])
  assert.deepEqual(decide(clone), { decision: 'run', reason: 'Browser gate runs: shallow or unreadable clone.' })
})

test('an unknown branch runs the browser gate', async (t) => {
  const { clone } = await branchClone(t)
  await commitFiles(clone, ['docs/operations.md'])
  assert.equal(decide(clone, '').decision, 'run')
})
