import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const publishScript = fileURLToPath(new URL('./publish.sh', import.meta.url))
const apiPush = 'push ghcr.io/simianw/share-tally-api:abc123'
const webPush = 'push ghcr.io/simianw/share-tally-web:abc123'

// Logs each command. Push number N ends as word N of PUSH_OUTCOMES says; a hung
// push ends only when the stub `timeout` below stops it. Like the real client,
// it then exits 0 on SIGTERM.
const dockerStub = `#!/bin/sh
case "$1" in
  login) cat >/dev/null; echo login >>"$DOCKER_LOG"; exit 0 ;;
  push) echo "push $2" >>"$DOCKER_LOG" ;;
  *) echo "$1" >>"$DOCKER_LOG"; exit 0 ;;
esac
number=$(grep -c '^push ' "$DOCKER_LOG")
case "$(echo "$PUSH_OUTCOMES" | cut -d ' ' -f "$number")" in
  ok) exit 0 ;;
  hang)
    case "$PUSH_STOP_SIGNAL" in
      KILL) exit 137 ;;
      TERM) exit 0 ;;
      *) echo 'hung forever' >>"$DOCKER_LOG"; exit 1 ;;
    esac ;;
  *) echo 'unknown blob' >&2; exit 1 ;;
esac
`
// Like BusyBox in the publish step's image, passes on the command's own status
// instead of reporting 124.
const timeoutStub = `#!/bin/sh
PUSH_STOP_SIGNAL=TERM
if [ "$1" = -s ]; then PUSH_STOP_SIGNAL="$2"; shift 2; fi
export PUSH_STOP_SIGNAL
shift
exec "$@"
`

async function publish(t, pushOutcomes) {
  const directory = await mkdtemp(join(tmpdir(), 'share-tally-publish-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const stubs = { docker: dockerStub, timeout: timeoutStub, sleep: '#!/bin/sh\n' }
  for (const [name, source] of Object.entries(stubs)) {
    await writeFile(join(directory, name), source)
    await chmod(join(directory, name), 0o755)
  }
  const log = join(directory, 'docker.log')
  const { status, stderr } = spawnSync('sh', [publishScript], {
    env: {
      ...process.env,
      PATH: `${directory}:${process.env.PATH}`,
      DOCKER_LOG: log,
      PUSH_OUTCOMES: pushOutcomes,
      PUSH_STOP_SIGNAL: '',
      GHCR_USERNAME: 'user',
      GHCR_TOKEN: 'token',
      DRONE_COMMIT_SHA: 'abc123',
      VITE_CLERK_PUBLISHABLE_KEY: 'pk_test_stub',
    },
    encoding: 'utf8',
  })
  return { status, stderr, docker: (await readFile(log, 'utf8')).trim().split('\n') }
}

test('a push that fails once is repeated and both images are published', async (t) => {
  const { status, stderr, docker } = await publish(t, 'fail ok ok')
  assert.equal(status, 0, stderr)
  assert.deepEqual(docker, ['login', 'build', 'build', apiPush, apiPush, webPush])
})

test('a push that keeps failing stops the release after three attempts', async (t) => {
  const { status, stderr, docker } = await publish(t, 'fail fail fail ok')
  assert.notEqual(status, 0)
  assert.deepEqual(docker, ['login', 'build', 'build', apiPush, apiPush, apiPush])
  assert.equal(stderr.match(/^Push attempt \d of 3 failed: /gm)?.length, 3, stderr)
})

test('each image has its own three attempts', async (t) => {
  const { status, stderr, docker } = await publish(t, 'fail fail ok fail fail ok')
  assert.equal(status, 0, stderr)
  assert.deepEqual(docker.slice(3), [apiPush, apiPush, apiPush, webPush, webPush, webPush])
})

test('a push that hangs is stopped and repeated', async (t) => {
  const { status, stderr, docker } = await publish(t, 'hang ok ok')
  assert.equal(status, 0, stderr)
  assert.deepEqual(docker.slice(3), [apiPush, apiPush, webPush])
})
