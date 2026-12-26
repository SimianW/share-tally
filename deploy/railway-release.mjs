import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const execute = promisify(execFile)

const tokenQuery = `query ReleaseTokenScope {
  projectToken { projectId environmentId }
}`
const updateMutation = `mutation UpdateReleaseImage($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) {
  serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input)
}`
const deployMutation = `mutation DeployReleaseImage($serviceId: String!, $environmentId: String!) {
  serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId)
}`
const deploymentQuery = `query ReleaseDeployment($id: String!) {
  deployment(id: $id) { id status }
}`
// Railway's first-party schema: deploymentCancel(id: String!): Boolean!.
// https://docs.railway.com/integrations/api/manage-deployments
const cancelMutation = `mutation CancelReleaseDeployment($id: String!) {
  deploymentCancel(id: $id)
}`

// Only fixed text may go in a ReleaseError: its message is printed to the build log.
class ReleaseError extends Error {
  constructor(step, reason) {
    super(`${step} (${reason})`)
  }
}

// API responses and runtime errors may include the token. Never print them.
function describe(error) {
  return error instanceof ReleaseError ? `${error.message}.` : 'Unexpected error.'
}

const authorizationMessages = ['Not Authorized', 'Project Token not found']

function required(name) {
  const value = process.env[name]
  if (!value) throw new ReleaseError('Release configuration', 'missing setting')
  return value
}

function duration(name, fallback) {
  const value = Number(process.env[name] ?? fallback)
  // Node's timers use a signed 32-bit delay; larger values become 1ms.
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2147483647) {
    throw new ReleaseError('Release configuration', 'invalid duration')
  }
  return value
}

async function main() {
  const sha = required('DRONE_COMMIT_SHA')
  const remote = required('DRONE_REMOTE_URL')
  // Drone serializes releases; an older queued commit must not replace main.
  // Capture Git's stderr too: URLs/errors may contain credentials.
  const { stdout } = await execute('git', ['ls-remote', '--', remote, 'refs/heads/main'], {
    timeout: 60000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).catch(() => {
    throw new ReleaseError('Git main lookup', 'command failed')
  })
  const mainSha = stdout.trim().split(/\s+/)[0]
  if (!mainSha) throw new ReleaseError('Git main lookup', 'main not found')
  if (mainSha !== sha) {
    console.log('Release superseded. Skipping Railway deployment.')
    return
  }
  const token = required('RAILWAY_PROJECT_TOKEN')
  const projectId = required('RAILWAY_PROJECT_ID')
  const environmentId = required('RAILWAY_ENVIRONMENT_ID')
  const apiServiceId = required('RAILWAY_API_SERVICE_ID')
  const webServiceId = required('RAILWAY_WEB_SERVICE_ID')
  if (apiServiceId === webServiceId) {
    throw new ReleaseError('Release configuration', 'API and web use the same service')
  }
  const endpoint = process.env.RAILWAY_API_URL || 'https://backboard.railway.com/graphql/v2'
  const requestTimeout = duration('RAILWAY_REQUEST_TIMEOUT_MS', 30000)
  // 300s pre-deploy + 300s health check, with 300s for image pulls/setup.
  const deploymentTimeout = duration('RAILWAY_DEPLOYMENT_TIMEOUT_MS', 900000)
  const pollInterval = duration('RAILWAY_POLL_INTERVAL_MS', 2000)
  console.log(`Railway deployment deadline: ${deploymentTimeout / 1000}s per service.`)

  async function request(step, query, variables, deadline = Infinity) {
    const remaining = Math.ceil(deadline - performance.now())
    if (remaining <= 0) throw new ReleaseError(step, 'deployment timed out')
    const timeout = Math.min(requestTimeout, remaining)
    let payload
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'Project-Access-Token': token },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(timeout),
      })
      if (!response.ok) throw new ReleaseError(step, `HTTP ${response.status}`)
      payload = await response.json()
    } catch (error) {
      if (error instanceof ReleaseError) throw error
      if (error.name === 'TimeoutError') {
        throw new ReleaseError(step, remaining <= requestTimeout ? 'deployment timed out' : 'request timed out')
      }
      throw new ReleaseError(step, error instanceof SyntaxError ? 'invalid JSON' : 'network error')
    }
    if (payload?.errors?.length) {
      const unauthorized = payload.errors.some((error) => authorizationMessages.includes(error?.message))
      throw new ReleaseError(step, unauthorized ? 'authorization error' : 'GraphQL error')
    }
    // Keep a received deployment ID if local processing crosses the deadline:
    // the caller can cancel it, or accept an authoritative SUCCESS status.
    return payload?.data
  }

  async function deploy(name, serviceId, image) {
    const deadline = performance.now() + deploymentTimeout
    const variables = { serviceId, environmentId }
    const updated = await request(`${name} image update`, updateMutation, {
      ...variables,
      input: { source: { image } },
    }, deadline)
    if (updated?.serviceInstanceUpdate !== true) throw new ReleaseError(`${name} image update`, 'rejected')
    const deployment = await request(`${name} deployment request`, deployMutation, variables, deadline)
    const id = deployment?.serviceInstanceDeployV2
    if (typeof id !== 'string' || !id) throw new ReleaseError(`${name} deployment request`, 'no deployment ID')
    const statusStep = `${name} deployment status`
    let terminalFailure = false
    try {
      while (true) {
        if (performance.now() >= deadline) throw new ReleaseError(statusStep, 'deployment timed out')
        const state = await request(statusStep, deploymentQuery, { id }, deadline)
        if (state?.deployment?.status === 'SUCCESS') return
        if (['FAILED', 'CRASHED', 'REMOVED', 'REMOVING', 'SKIPPED'].includes(state?.deployment?.status)) {
          terminalFailure = true
          throw new ReleaseError(statusStep, 'deployment failed')
        }
        if (!['INITIALIZING', 'BUILDING', 'DEPLOYING', 'QUEUED', 'WAITING', 'NEEDS_APPROVAL', 'SLEEPING'].includes(state?.deployment?.status)) {
          throw new ReleaseError(statusStep, 'unknown status')
        }
        await delay(Math.min(pollInterval, Math.max(0, deadline - performance.now())))
      }
    } catch (error) {
      if (!terminalFailure) {
        // Cleanup needs its own request budget, not the expired deployment deadline.
        try {
          const cancelled = await request(`${name} cancellation`, cancelMutation, { id })
          if (cancelled?.deploymentCancel !== true) throw new ReleaseError(`${name} cancellation`, 'rejected')
        } catch (cancelError) {
          // The API may reject cancellation if activation raced the failed poll.
          console.error(`Railway deployment cancellation failed; deployment may still activate. ${describe(cancelError)}`)
        }
      }
      throw error
    }
  }
  const scope = await request('Token validation', tokenQuery, {})
  if (scope?.projectToken?.projectId !== projectId || scope?.projectToken?.environmentId !== environmentId) {
    throw new ReleaseError('Token validation', 'project or environment mismatch')
  }
  await deploy('API', apiServiceId, `ghcr.io/simianw/share-tally-api:${sha}`)
  console.log('API deployment succeeded.')
  await deploy('Web', webServiceId, `ghcr.io/simianw/share-tally-web:${sha}`)
  console.log('Web deployment succeeded.')
}

main().catch((error) => {
  console.error(`Railway release failed. ${describe(error)}`)
  process.exitCode = 1
})
