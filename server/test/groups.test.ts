import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool, type PoolClient } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

let container: StartedPostgreSqlContainer | undefined;
let pool: Pool;
let child: ChildProcess | undefined;
let baseUrl: string;
let serverErrors = '';

async function startServer() {
  assert.ok(container);
  // Never read .env or use the developer's DATABASE_URL in this suite.
  const processUnderTest = fork(new URL('./server-process.ts', import.meta.url), {
    execArgv: ['--import=tsx'],
    env: { PATH: process.env.PATH, DATABASE_URL: container.getConnectionUri() },
    stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
  });
  processUnderTest.stderr!.on('data', (chunk: Buffer) => {
    serverErrors += chunk.toString();
    process.stderr.write(chunk);
  });
  child = processUnderTest;
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Test server startup timed out')), 10_000);
    processUnderTest.once('message', (message) => {
      clearTimeout(timer);
      if (typeof message !== 'number') reject(new Error('Invalid server port'));
      else resolve(message);
    });
    processUnderTest.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Test server exited before startup: ${code}`));
    });
    processUnderTest.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  baseUrl = `http://127.0.0.1:${port}`;
}

function waitForProcessMessage(expected: string) {
  return new Promise<void>((resolve, reject) => {
    assert.ok(child);
    const onMessage = (message: unknown) => {
      if (message !== expected) return;
      child!.off('message', onMessage);
      resolve();
    };
    child.on('message', onMessage);
    child.once('exit', code => { child?.off('message', onMessage); reject(new Error(`Server exited before ${expected}: ${code}`)); });
  });
}

async function stopServer() {
  const running = child;
  child = undefined;
  if (!running || running.exitCode !== null || running.signalCode !== null) return;
  const exited = once(running, 'exit');
  const timer = setTimeout(() => running.kill('SIGKILL'), 5_000);
  running.kill('SIGTERM');
  try { await exited; } finally { clearTimeout(timer); }
}

before(async () => {
  container = await new PostgreSqlContainer('postgres:17.6-alpine').start();
  pool = new Pool({ connectionString: container.getConnectionUri() });
  // Apply the committed migration history, rather than creating a test-only schema.
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
  await startServer();
}, { timeout: 120_000 });

after(async () => {
  try { await stopServer(); }
  finally {
    try { await pool?.end(); }
    finally { await container?.stop(); }
  }
});

beforeEach(async () => {
  // 仅清空本测试创建的临时数据库。
  //
  // 三张表一起清空，避免外键引用阻止 TRUNCATE。
  // 不要把这条语句拿去开发或生产数据库手动执行。
  await pool.query(
    'TRUNCATE TABLE note_photos, item_claims, bill_items, receipt_evidence, receipt_photos, receipt_drafts, repayments, bill_shares, bills, group_members, groups, users',
  )
  await clerk('reset-profiles', 'profiles-reset');
})

// Controls the test server's Clerk account fields, as Clerk itself would hold them.
async function clerk(message: unknown, reply: string) {
  const replied = waitForProcessMessage(reply);
  child!.send(message as string);
  await replied;
}
const setProfile = (clerkUserId: string, profile: { username?: string | null; firstName?: string | null; lastName?: string | null; updatedAt?: number }) =>
  clerk({ setProfile: { clerkUserId, ...profile } }, 'profile-set');


async function api(path: string, token = 'alice-token', method = 'GET', body?: unknown) {
  return fetch(`${baseUrl}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
}

async function json(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response.json();
}

async function create(token = 'alice-token', icon = { type: 'unicode', value: '👨‍👩‍👧‍👦' }) {
  return (await json(await api('/groups', token, 'POST', { name: ' Costco ', icon }), 201)).group;
}

test('creating a group persists its creator membership and returns the same icon contract', async () => {
  const group = await create();
  assert.equal(group.name, 'Costco');
  assert.deepEqual(group.icon, { type: 'unicode', value: '👨‍👩‍👧‍👦' });
  assert.equal(group.isOwner, true);
  assert.equal(group.memberCount, 1);
  const detail = (await json(await api(`/groups/${group.id}`))).group;
  assert.equal(detail.members.length, 1);
  assert.equal(detail.members[0].displayName, 'Alice');
  assert.equal(detail.members[0].id, group.createdBy);
  assert.equal(detail.members[0].isCurrentUser, true);
  assert.deepEqual((await json(await api('/groups'))).groups, [group]);
  await stopServer();
  await startServer();
  assert.deepEqual((await json(await api(`/groups/${group.id}`))).group, detail);
});

test('the owner invites a friend, repeated joins preserve membership, and outsiders see no group data', async () => {
  const group = await create();
  assert.deepEqual((await json(await api('/groups', 'bob-token'))).groups, []);
  await json(await api(`/groups/${group.id}`, 'bob-token'), 404);
  const invitation = await json(await api(`/groups/${group.id}/invitation`));
  assert.match(invitation.path, /^\/#\/join\/[0-9a-f]{64}$/);
  const token = invitation.path.split('/').at(-1);
  const joined = await json(await api('/groups/join', 'bob-token', 'POST', { token }));
  assert.equal(joined.group.id, group.id);
  assert.equal(joined.group.isOwner, false);
  const again = await json(await api('/groups/join', 'bob-token', 'POST', { token }));
  assert.deepEqual(again, joined);
  const detail = (await json(await api(`/groups/${group.id}`, 'bob-token'))).group;
  assert.deepEqual(detail.members.map((m: { displayName: string }) => m.displayName).sort(), ['Alice', 'Bob']);
  assert.equal(detail.memberCount, 2);
  await json(await api(`/groups/${group.id}/invitation`, 'bob-token'), 403);
  await json(await api(`/groups/${group.id}/invitation`, 'bob-token', 'POST'), 403);
  await json(await api(`/groups/${group.id}/invitation`, 'carol-token'), 404);
  const newInvitation = await json(await api(`/groups/${group.id}/invitation`, 'alice-token', 'POST'));
  assert.notEqual(newInvitation.path, invitation.path);
  assert.deepEqual(await json(await api(`/groups/${group.id}/invitation`)), newInvitation);
  await json(await api('/groups/join', 'carol-token', 'POST', { token }), 404);
  await json(await api(`/groups/${group.id}`, 'carol-token'), 404);
  assert.equal((await json(await api(`/groups/${group.id}`, 'bob-token'))).group.memberCount, 2);
  const newToken = newInvitation.path.split('/').at(-1);
  const third = await json(await api('/groups/join', 'carol-token', 'POST', { token: newToken }));
  assert.equal(third.group.memberCount, 3);
  for (const response of [await api('/groups'), await api(`/groups/${group.id}`, 'bob-token')]) {
    const text = await response.text();
    assert.ok(!text.includes(newToken));
    assert.ok(!text.includes('clerkUserId'));
    assert.ok(!text.includes('invitationToken'));
  }
});

test('anonymous and forged identities cannot read groups or manage invitations', async () => {
  const group = await create();
  const path = `/groups/${group.id}`;
  for (const [url, method, body] of [
    ['/groups', 'GET', undefined], ['/groups', 'POST', { name: 'Fake', icon: { type: 'lucide', value: 'house' } }],
    [path, 'GET', undefined], [`${path}/deletion`, 'GET', undefined], [`${path}/invitation`, 'GET', undefined],
    [`${path}/invitation`, 'POST', undefined], ['/groups/join', 'POST', { token: '0'.repeat(64) }],
  ] as const) {
    await json(await api(url, 'unknown-token', method, body), 401);
  }
  await json(await api(`${path}?userId=${group.createdBy}`, 'bob-token'), 404);
  await json(await api(`${path}/invitation?userId=${group.createdBy}`, 'bob-token', 'POST', { createdBy: group.createdBy }), 404);
  const forged = await fetch(`${baseUrl}/api${path}`, {
    headers: { Authorization: 'Bearer bob-token', 'x-user-id': group.createdBy, 'x-clerk-user-id': 'user_test_alice' },
  });
  await json(forged, 404);
  await json(await api('/groups/not-a-uuid'), 404);
  await json(await api('/groups/00000000-0000-0000-0000-000000000000'), 404);
  await json(await api(path, 'bob-token', 'DELETE', { userId: group.createdBy }), 404);
  assert.equal((await api(path, 'alice-token', 'PATCH', { userId: group.createdBy })).status, 404);
});

test('invalid bodies and links grant no membership or group', async () => {
  for (const body of [null, [], {}, { name: ' ', icon: { type: 'lucide', value: 'house' } },
    { name: 'x'.repeat(41), icon: { type: 'unicode', value: 'A' } },
    { name: 'bad\u0000name', icon: { type: 'unicode', value: 'A' } },
    { name: 'Costco', icon: { type: 'unicode', value: 'ab' } }]) {
    await json(await api('/groups', 'alice-token', 'POST', body), 400);
  }
  for (const token of [undefined, '', 42, 'not-a-link', '0'.repeat(64)]) {
    await json(await api('/groups/join', 'bob-token', 'POST', { token, groupId: 'ignored' }), 404);
  }
  assert.deepEqual((await json(await api('/groups'))).groups, []);
  assert.deepEqual((await json(await api('/groups', 'bob-token'))).groups, []);
  for (const [body, status] of [['{', 400], [JSON.stringify({ text: 'a'.repeat(20_000) }), 413]] as const) {
    const response = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST', headers: { Authorization: 'Bearer alice-token', 'Content-Type': 'application/json' }, body,
    });
    assert.equal(response.status, status);
    assert.equal(typeof (await response.json()).error, 'string');
  }
});

test('Lucide and visible Unicode icons survive persistence', async () => {
  for (const icon of [{ type: 'lucide', value: 'house' }, { type: 'unicode', value: ':' },
    { type: 'unicode', value: 'A' }, { type: 'unicode', value: '中' }, { type: 'unicode', value: '👍🏽' }]) {
    const group = await create('alice-token', icon);
    assert.deepEqual((await json(await api(`/groups/${group.id}`))).group.icon, icon);
  }
});

test('membership failure rolls back group creation', async () => {
  await pool.query(`CREATE FUNCTION reject_membership() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'deliberate test failure'; END $$;
    CREATE TRIGGER reject_membership BEFORE INSERT ON group_members FOR EACH ROW EXECUTE FUNCTION reject_membership();`);
  try {
    await json(await api('/groups', 'alice-token', 'POST', { name: 'Rollback', icon: { type: 'unicode', value: 'A' } }), 500);
    assert.deepEqual((await json(await api('/groups'))).groups, []);
    // Listing alone could hide an orphan group; verify the agreed persisted outcome too.
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM groups')).rows[0].count, 0);
  } finally {
    await pool.query('DROP TRIGGER reject_membership ON group_members; DROP FUNCTION reject_membership()');
  }
});

test('concurrent invitation retrieval and repeated joins produce one token and one membership', async () => {
  const group = await create();
  const invitations = await Promise.all(Array.from({ length: 6 }, async () => json(await api(`/groups/${group.id}/invitation`))));
  for (const invite of invitations) assert.deepEqual(invite, invitations[0]);
  const token = invitations[0].path.split('/').at(-1);
  const joins = await Promise.all(Array.from({ length: 8 }, async () => json(await api('/groups/join', 'bob-token', 'POST', { token }))));
  for (const join of joins) assert.equal(join.group.memberCount, 2);
  const creatorJoin = await json(await api('/groups/join', 'alice-token', 'POST', { token }));
  assert.equal(creatorJoin.group.memberCount, 2);
  assert.equal(creatorJoin.group.isOwner, true);
  assert.equal((await json(await api('/groups', 'bob-token'))).groups.length, 1);
});

test('a join waiting behind invitation regeneration cannot use the old token', async () => {
  const group = await create();
  const old = await json(await api(`/groups/${group.id}/invitation`));
  const token = old.path.split('/').at(-1);
  await pool.query(`CREATE FUNCTION pause_rotation() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock(7143); RETURN NEW; END $$;
    CREATE TRIGGER pause_rotation AFTER UPDATE OF invitation_token ON groups
      FOR EACH ROW EXECUTE FUNCTION pause_rotation();`);
  const blocker = await pool.connect();
  let rotation: Promise<Response> | undefined;
  let joining: Promise<Response> | undefined;
  async function waitForLock(event: string) {
    const deadline = Date.now() + 5_000;
    while (true) {
      const result = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = $1`, [event]);
      if (result.rowCount) return;
      assert.ok(Date.now() < deadline, `Expected ${event} contention`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  try {
    await blocker.query('SELECT pg_advisory_lock(7143)');
    rotation = api(`/groups/${group.id}/invitation`, 'alice-token', 'POST');
    void rotation.catch(() => {});
    await waitForLock('advisory');
    joining = api('/groups/join', 'bob-token', 'POST', { token });
    void joining.catch(() => {});
    await waitForLock('transactionid');
    await blocker.query('SELECT pg_advisory_unlock(7143)');
    const renewed = await json(await rotation);
    assert.notEqual(renewed.path, old.path);
    await json(await joining, 404);
    assert.deepEqual((await json(await api('/groups', 'bob-token'))).groups, []);
  } finally {
    await blocker.query('SELECT pg_advisory_unlock_all()');
    blocker.release();
    await Promise.allSettled([rotation, joining]);
    await pool.query('DROP TRIGGER pause_rotation ON groups; DROP FUNCTION pause_rotation()');
  }
});


test('membership cap serializes competing joins and permits repeats at capacity', async () => {
  const group = (await json(await api('/groups', 'alice-token', 'POST', {
    name: 'Capacity', icon: { type: 'lucide', value: 'shopping-basket' },
  }), 201)).group;
  const invitation = await json(await api(`/groups/${group.id}/invitation`));
  const token = invitation.path.split('/').at(-1);
  for (let i = 1; i <= 14; i++)
    await json(await api('/groups/join', `member-${i}-token`, 'POST', { token }));
  const competing = await Promise.all([15, 16].map(i =>
    api('/groups/join', `member-${i}-token`, 'POST', { token })));
  assert.deepEqual(competing.map(r => r.status).sort(), [200, 409]);
  const rejected = competing.find(r => r.status === 409)!;
  assert.match((await rejected.json()).error, /full.*16/i);
  await json(await api('/groups/join', 'member-17-token', 'POST', { token }), 409);
  const repeats = await Promise.all([1, 1].map(i =>
    api('/groups/join', `member-${i}-token`, 'POST', { token })));
  for (const response of repeats) assert.equal((await json(response)).group.memberCount, 16);
  const detail = (await json(await api(`/groups/${group.id}`))).group;
  assert.equal(detail.members.length, 16);
  assert.equal(new Set(detail.members.map((m: { id: string }) => m.id)).size, 16);
});

async function inviteMember(groupId: string, token = 'bob-token') {
  const invitation = await json(await api(`/groups/${groupId}/invitation`));
  await json(await api('/groups/join', token, 'POST', { token: invitation.path.split('/').at(-1) }));
  return invitation.path.split('/').at(-1) as string;
}

async function groupBill(groupId: string, aliceId: string, bobId: string) {
  return (await json(await api(`/groups/${groupId}/bills`, 'alice-token', 'POST', {
    requestId: crypto.randomUUID(), title: 'Shared lunch', purchaseDate: '2026-01-01',
    timeZone: 'America/Toronto', notes: '', totalCents: 1000,
    participantIds: [aliceId, bobId],
  }), 201)).bill;
}

test('only the group owner can delete a cleared group; deletion hides every entry point', async () => {
  const group = await create();
  const invitationToken = await inviteMember(group.id);
  const other = await create('bob-token');
  const eligibilityPath = `/groups/${group.id}/deletion`;
  assert.deepEqual(await json(await api(eligibilityPath)), { eligible: true, reasons: [] });
  await json(await api(eligibilityPath, 'bob-token'), 403);
  await json(await api(eligibilityPath, 'carol-token'), 404);
  await json(await api(`/groups/${group.id}`, 'bob-token', 'DELETE'), 403);
  await json(await api(`/groups/${group.id}`, 'carol-token', 'DELETE'), 404);
  assert.equal((await pool.query('SELECT deleted_at FROM groups WHERE id = $1', [group.id])).rows[0].deleted_at, null);

  const deleted = await json(await api(`/groups/${group.id}`, 'alice-token', 'DELETE'));
  assert.deepEqual(deleted, { deleted: true });
  assert.ok((await pool.query('SELECT deleted_at FROM groups WHERE id = $1', [group.id])).rows[0].deleted_at);
  await json(await api(eligibilityPath), 404);
  await json(await api(eligibilityPath, 'bob-token'), 404);
  assert.deepEqual((await json(await api('/groups'))).groups, []);
  assert.deepEqual((await json(await api('/groups', 'bob-token'))).groups.map((g: { id: string }) => g.id), [other.id]);
  assert.deepEqual((await json(await api('/attention'))).actions, []);
  assert.deepEqual((await json(await api('/attention', 'bob-token'))).actions, []);
  for (const memberToken of ['alice-token', 'bob-token']) {
    for (const path of [
      `/groups/${group.id}`, `/groups/${group.id}/bills`, `/groups/${group.id}/receipt-drafts`, `/groups/${group.id}/invitation`,
      `/groups/${group.id}/events`,
    ]) await json(await api(path, memberToken), 404);
    await json(await api(`/groups/${group.id}/invitation`, memberToken, 'POST'), 404);
    await json(await api(`/groups/${group.id}/receipt-preview/prices`, memberToken, 'POST', {}), 404);
    await json(await api(`/groups/${group.id}`, memberToken, 'DELETE'), 404);
  }
  await json(await api('/groups/join', 'carol-token', 'POST', { token: invitationToken }), 404);
  await json(await api(`/groups/${group.id}/bills`, 'alice-token', 'POST', {
    requestId: crypto.randomUUID(), title: 'No more bills', purchaseDate: '2026-01-01',
    timeZone: 'America/Toronto', notes: '', totalCents: 100,
    participantIds: [group.createdBy],
  }), 404);
  await json(await api(`/groups/${group.id}/repayments`, 'bob-token', 'POST', {
    requestId: crypto.randomUUID(), recipientId: group.createdBy, amountCents: 100,
  }), 404);
});

test('deletion notifies every connected member with its name after commit, then ends their streams', async () => {
  const group = await create();
  await inviteMember(group.id);
  const controllers = [new AbortController(), new AbortController()];
  // Bob spells the ID in uppercase; his stream must hear the same events.
  const watched = [group.id, group.id.toUpperCase()];
  const responses = await Promise.all(['alice-token', 'bob-token'].map((token, i) =>
    fetch(`${baseUrl}/api/groups/${watched[i]}/events`, {
      headers: { Authorization: `Bearer ${token}` }, signal: controllers[i]!.signal,
    })));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  }
  // Fetch resolves when the ready frame flushes. Reading the whole body waits for EOF.
  const bodies = responses.map(response => response.text());
  const ended = bodies.map(() => false);
  bodies.forEach((body, index) => { void body.then(() => { ended[index] = true; }, () => {}); });
  try {
    await pool.query(`CREATE FUNCTION reject_group_delete_event() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced rollback'; END; $$;
      CREATE TRIGGER reject_group_delete_event AFTER UPDATE OF deleted_at ON groups
        FOR EACH ROW EXECUTE FUNCTION reject_group_delete_event();`);
    try {
      await json(await api(`/groups/${group.id}`, 'alice-token', 'DELETE'), 500);
      assert.deepEqual(ended, [false, false]);
      assert.equal((await pool.query('SELECT deleted_at FROM groups WHERE id = $1', [group.id])).rows[0].deleted_at, null);
    } finally {
      await pool.query('DROP TRIGGER reject_group_delete_event ON groups; DROP FUNCTION reject_group_delete_event()');
    }

    await json(await api(`/groups/${group.id}`, 'alice-token', 'DELETE'));
    assert.ok((await pool.query('SELECT deleted_at FROM groups WHERE id = $1', [group.id])).rows[0].deleted_at);
    const timeout = AbortSignal.timeout(5_000);
    const streams = await Promise.race([
      Promise.all(bodies),
      new Promise<never>((_, reject) => timeout.addEventListener('abort', () => reject(new Error('Group streams did not end')), { once: true })),
    ]);
    for (const stream of streams) {
      const frames = stream.trim().split('\n\n').filter(frame => !frame.startsWith(':'));
      assert.match(frames[0]!, /^event: ready\ndata: /);
      assert.ok(JSON.parse(frames[0]!.split('data: ')[1]!).expiresInMs > 0);
      assert.deepEqual(frames.slice(1), [
        `event: group-deleted\ndata: ${JSON.stringify({ id: group.id, name: group.name })}`,
      ]);
    }
  } finally {
    for (const controller of controllers) controller.abort();
    await Promise.allSettled(bodies);
  }
});

test('completed bills and confirmed repayments remain stored after a cleared group is deleted', async () => {
  const group = await create();
  await inviteMember(group.id);
  const bobId = (await json(await api(`/groups/${group.id}`))).group.members
    .find((m: { displayName: string }) => m.displayName === 'Bob').id;
  const bill = await groupBill(group.id, group.createdBy, bobId);
  await json(await api(`/bills/${bill.id}/share`, 'alice-token', 'POST', {
    amountCents: 400, revision: bill.revision, expectedAmountCents: null,
  }));
  const completed = (await json(await api(`/bills/${bill.id}/share`, 'bob-token', 'POST', {
    amountCents: 600, revision: bill.revision, expectedAmountCents: null,
  }))).bill;
  assert.ok(completed.completedAt);
  const balanceReason = { code: 'nonzero_balances', members: [
    { userId: group.createdBy, displayName: 'Alice', netCents: 600 },
    { userId: bobId, displayName: 'Bob', netCents: -600 },
  ].sort((a, b) => a.userId.localeCompare(b.userId)) };
  assert.deepEqual(await json(await api(`/groups/${group.id}/deletion`)), { eligible: false, reasons: [balanceReason] });
  const nonzero = await json(await api(`/groups/${group.id}`, 'alice-token', 'DELETE'), 409);
  assert.deepEqual(nonzero.reasons, [balanceReason]);
  assert.match(nonzero.error, /balance/i);
  const repayment = (await json(await api(`/groups/${group.id}/repayments`, 'bob-token', 'POST', {
    requestId: crypto.randomUUID(), recipientId: group.createdBy, amountCents: 600,
  }), 201)).repayment;
  await json(await api(`/groups/${group.id}`, 'alice-token', 'DELETE'), 409);
  await json(await api(`/repayments/${repayment.id}/decision`, 'alice-token', 'POST', { decision: 'confirmed' }));
  assert.deepEqual((await json(await api(`/groups/${group.id}/bills`, 'bob-token'))).ledger.entries
    .map((entry: { id: string }) => entry.id), [bill.id, repayment.id]);
  await json(await api(`/groups/${group.id}`, 'alice-token', 'DELETE'));
  for (const token of ['alice-token', 'bob-token']) await json(await api(`/groups/${group.id}/bills`, token), 404);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM bills WHERE group_id = $1', [group.id])).rows[0].n, 1);
  assert.equal((await pool.query('SELECT status FROM repayments WHERE id = $1', [repayment.id])).rows[0].status, 'confirmed');
  await json(await api(`/bills/${bill.id}`), 404);
  await json(await api(`/repayments/${repayment.id}/decision`, 'alice-token', 'POST', { decision: 'confirmed' }), 404);
});

test('incomplete bills and pending repayments each block deletion independently', async () => {
  const group = await create();
  await inviteMember(group.id);
  const bill = await groupBill(group.id, group.createdBy,
    (await json(await api(`/groups/${group.id}`))).group.members.find((m: { displayName: string }) => m.displayName === 'Bob').id);
  const incompleteReason = { code: 'incomplete_bills', count: 1 };
  assert.deepEqual(await json(await api(`/groups/${group.id}/deletion`)), { eligible: false, reasons: [incompleteReason] });
  const incomplete = await json(await api(`/groups/${group.id}`, 'alice-token', 'DELETE'), 409);
  assert.deepEqual(incomplete.reasons, [incompleteReason]);
  assert.match(incomplete.error, /incomplete/i);
  await json(await api(`/bills/${bill.id}/cancel`, 'alice-token', 'POST', { revision: bill.revision }));
  const repayment = (await json(await api(`/groups/${group.id}/repayments`, 'bob-token', 'POST', {
    requestId: crypto.randomUUID(), recipientId: group.createdBy, amountCents: 100,
  }), 201)).repayment;
  const pendingReason = { code: 'pending_repayments', count: 1 };
  assert.deepEqual(await json(await api(`/groups/${group.id}/deletion`)), { eligible: false, reasons: [pendingReason] });
  const pending = await json(await api(`/groups/${group.id}`, 'alice-token', 'DELETE'), 409);
  assert.deepEqual(pending.reasons, [pendingReason]);
  assert.match(pending.error, /pending/i);
  await json(await api(`/repayments/${repayment.id}/decision`, 'alice-token', 'POST', { decision: 'rejected' }));
  await json(await api(`/groups/${group.id}`, 'alice-token', 'DELETE'));
});

test('a receipt draft does not block deletion and becomes inaccessible afterward', async () => {
  const group = await create();
  const draftId = crypto.randomUUID();
  await pool.query('INSERT INTO receipt_drafts (id, group_id, initiator_id, data) VALUES ($1, $2, $3, $4)',
    [draftId, group.id, group.createdBy, JSON.stringify({ items: [], title: 'Unfinished' })]);
  assert.equal((await json(await api(`/groups/${group.id}/receipt-drafts`))).drafts.length, 1);
  await json(await api(`/groups/${group.id}`, 'alice-token', 'DELETE'));
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM receipt_drafts WHERE id = $1', [draftId])).rows[0].n, 0);
  await json(await api(`/receipt-drafts/${draftId}`), 404);
  await json(await api(`/groups/${group.id}/receipt-drafts/${draftId}`, 'alice-token', 'PUT', {
    revision: 1, data: { mode: 'manual', title: 'Unfinished', purchaseDate: '2026-01-01', timeZone: 'America/Toronto',
      notes: '', totalCents: 100, participantIds: [group.createdBy], items: [] },
  }), 404);
  await json(await api(`/receipt-drafts/${draftId}/initialize`, 'alice-token', 'POST', { revision: 1 }), 404);
  await json(await api(`/groups/${group.id}/receipt-drafts`), 404);
});

test('deletion purges draft and initiated bill photos, note photos and evidence while keeping reviewed items and receipt text', async () => {
  const group = await create();
  const unrelated = await create('bob-token');
  const draftId = crypto.randomUUID();
  const initiatedId = crypto.randomUUID();
  const unrelatedId = crypto.randomUUID();
  const billId = crypto.randomUUID();
  await pool.query(`INSERT INTO bills
    (id, group_id, initiator_id, request_id, request_payload, mode, title, purchase_date, total_cents, completed_at, adjustment_cents)
    VALUES ($1, $2, $3, $4, '{}', 'items', 'Reviewed items', '2026-01-01', 100, now(), 0)`,
    [billId, group.id, group.createdBy, crypto.randomUUID()]);
  await pool.query('INSERT INTO bill_shares (bill_id, user_id, amount_cents, confirmed_at) VALUES ($1, $2, 100, now())',
    [billId, group.createdBy]);
  const itemId = crypto.randomUUID();
  await pool.query(`INSERT INTO bill_items
    (id, bill_id, position, name, original_text, quantity, amount_cents, discount_cents, final_cents)
    VALUES ($1, $2, 0, 'Apple', 'APPLE', '1', 100, 0, 100)`, [itemId, billId]);
  for (const [id, groupId, initiatorId, linkedBill] of [
    [draftId, group.id, group.createdBy, null],
    [initiatedId, group.id, group.createdBy, billId],
    [unrelatedId, unrelated.id, unrelated.createdBy, null],
  ]) {
    await pool.query('INSERT INTO receipt_drafts (id, group_id, initiator_id, data, bill_id) VALUES ($1, $2, $3, $4, $5)',
      [id, groupId, initiatorId, JSON.stringify({ title: 'Reviewed receipt', receipt: { text: 'APPLE 1.00', evidence: { total: { text: '1.00' } }, taxLabel: 'HST' }, items: [{ name: 'Apple', evidence: { text: 'APPLE' } }] }), linkedBill]);
    await pool.query("INSERT INTO receipt_photos (draft_id, base64, expires_at) VALUES ($1, 'cGhvdG8=', now() + interval '6 months')", [id]);
    await pool.query("INSERT INTO receipt_evidence (draft_id, analysis) VALUES ($1, '{\"raw\":true}')", [id]);
  }
  // Note photos on an uninitiated draft and on the initiated bill, and one in another group.
  const notePhoto = async (owner: 'draft_id' | 'bill_id', id: string) => (await pool.query(
    `INSERT INTO note_photos (${owner}, position, bytes) VALUES ($1, 0, $2) RETURNING id`, [id, Buffer.from('note photo')])).rows[0].id;
  const purgedNotes = [await notePhoto('draft_id', draftId), await notePhoto('bill_id', billId)];
  const survivingNote = await notePhoto('draft_id', unrelatedId);
  assert.equal((await api(`/note-photos/${purgedNotes[1]}`)).status, 200);
  assert.deepEqual(await json(await api(`/groups/${group.id}/deletion`)), { eligible: true, reasons: [] });
  await json(await api(`/groups/${group.id}`, 'alice-token', 'DELETE'));
  for (const table of ['receipt_photos', 'receipt_evidence']) {
    const remaining = await pool.query(`SELECT draft_id FROM ${table} ORDER BY draft_id`);
    assert.deepEqual(remaining.rows.map(row => row.draft_id), [unrelatedId]);
  }
  const drafts = await pool.query('SELECT id, data FROM receipt_drafts ORDER BY id');
  assert.deepEqual(drafts.rows.map(row => row.id).sort(), [initiatedId, unrelatedId].sort());
  const retained = drafts.rows.find(row => row.id === initiatedId).data;
  assert.deepEqual(retained.receipt, { text: 'APPLE 1.00' });
  assert.deepEqual(retained.items, [{ name: 'Apple' }]);
  assert.ok(drafts.rows.find(row => row.id === unrelatedId).data.receipt.evidence);
  assert.equal((await pool.query('SELECT name FROM bill_items WHERE id = $1', [itemId])).rows[0].name, 'Apple');
  await json(await api(`/receipt-drafts/${initiatedId}/photo`), 404);
  assert.deepEqual((await pool.query('SELECT id FROM note_photos')).rows.map(row => row.id), [survivingNote]);
  for (const id of purgedNotes) await json(await api(`/note-photos/${id}`), 404);
  assert.equal((await api(`/note-photos/${survivingNote}`, 'bob-token')).status, 200);
  // The scheduled expiry pass still handles another group's surviving photos.
  await pool.query("UPDATE receipt_photos SET expires_at = now() - interval '1 day' WHERE draft_id = $1", [unrelatedId]);
  const purged = once(child!, 'message'); child!.send('purge-photos');
  assert.equal((await purged)[0], 'photos-purged');
  assert.equal((await pool.query('SELECT base64 FROM receipt_photos WHERE draft_id = $1', [unrelatedId])).rows[0].base64, '');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM receipt_evidence WHERE draft_id = $1', [unrelatedId])).rows[0].n, 0);
});

test('deleting a group while receipt interpretation is held discards late completion quietly', async () => {
  const group = await create();
  const id = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const data = { mode: 'items', title: 'Scanning', purchaseDate: '2026-01-01', timeZone: 'America/Toronto',
    notes: '', totalCents: 300, participantIds: [group.createdBy],
    items: [{ id: itemId, name: 'Apple', originalText: 'APPLE', quantity: '1', amountCents: 300,
      discountCents: 0, finalCents: 300, taxable: null, manualFinal: false }] };
  const sharp = (await import('sharp')).default;
  const photoBase64 = (await sharp({ create: { width: 30, height: 60, channels: 3, background: 'white' } }).png().toBuffer()).toString('base64');
  const saved = (await json(await api(`/groups/${group.id}/receipt-drafts/${id}`, 'alice-token', 'PUT',
    { revision: 0, data, photoBase64 }))).draft;
  const recording = once(child!, 'message'); child!.send('recorded-evidence');
  assert.equal((await recording)[0], 'recorded-evidence-ready');
  const holding = once(child!, 'message'); child!.send('hold-model');
  assert.equal((await holding)[0], 'holding-model');
  const errorsBefore = serverErrors.length;
  try {
    const held = once(child!, 'message');
    const scan = await json(await api(`/receipt-drafts/${id}/extract`, 'alice-token', 'POST',
      { revision: saved.revision }));
    assert.equal((await held)[0], 'model-held');
    assert.equal(scan.draft.processingStatus, 'processing');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM receipt_evidence WHERE draft_id = $1', [id])).rows[0].n, 1);
    assert.deepEqual(await json(await api(`/groups/${group.id}/deletion`)), { eligible: true, reasons: [] });
    await json(await api(`/groups/${group.id}`, 'alice-token', 'DELETE'));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM receipt_drafts WHERE id = $1', [id])).rows[0].n, 0);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM receipt_photos WHERE draft_id = $1', [id])).rows[0].n, 0);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM receipt_evidence WHERE draft_id = $1', [id])).rows[0].n, 0);
    const tracking = once(child!, 'message'); child!.send('track-processing-settled');
    assert.equal((await tracking)[0], 'tracking-processing-settled');
    const released = waitForProcessMessage('model-released');
    const settled = waitForProcessMessage('receipt-processing-settled');
    child!.send('release-model');
    await Promise.all([released, settled]);
    await json(await api(`/receipt-drafts/${id}`), 404);
    await json(await api(`/receipt-drafts/${id}/initialize`, 'alice-token', 'POST', { revision: scan.draft.revision }), 404);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM receipt_drafts WHERE id = $1', [id])).rows[0].n, 0);
    assert.equal(serverErrors.slice(errorsBefore).includes('Receipt processing completion failed'), false);
  } finally {
    child!.send('release-model');
    const stopped = once(child!, 'message'); child!.send('recorded-evidence-off');
    assert.equal((await stopped)[0], 'recorded-evidence-stopped');
  }
});

test('bill and repayment creation waiting behind deletion cannot create records', async () => {
  const group = await create();
  await inviteMember(group.id);
  await pool.query(`CREATE FUNCTION pause_group_delete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock(7643); RETURN NEW; END $$;
    CREATE TRIGGER pause_group_delete AFTER UPDATE OF deleted_at ON groups
      FOR EACH ROW EXECUTE FUNCTION pause_group_delete();`);
  const blocker = await pool.connect();
  let deletion: Promise<Response> | undefined;
  let bill: Promise<Response> | undefined;
  let repayment: Promise<Response> | undefined;
  try {
    await blocker.query('SELECT pg_advisory_lock(7643)');
    deletion = api(`/groups/${group.id}`, 'alice-token', 'DELETE');
    void deletion.catch(() => {});
    const deadline = Date.now() + 5_000;
    while (true) {
      const result = await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory'");
      if (result.rowCount) break;
      assert.ok(Date.now() < deadline, 'Expected deletion to pause before committing');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    bill = api(`/groups/${group.id}/bills`, 'alice-token', 'POST', {
      requestId: crypto.randomUUID(), title: 'Late bill', purchaseDate: '2026-01-01',
      timeZone: 'America/Toronto', notes: '', totalCents: 100,
      participantIds: [group.createdBy],
    });
    repayment = api(`/groups/${group.id}/repayments`, 'bob-token', 'POST', {
      requestId: crypto.randomUUID(), recipientId: group.createdBy, amountCents: 100,
    });
    void bill.catch(() => {});
    void repayment.catch(() => {});
    await blocker.query('SELECT pg_advisory_unlock(7643)');
    await json(await deletion);
    await json(await bill, 404);
    await json(await repayment, 404);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM bills WHERE group_id = $1', [group.id])).rows[0].n, 0);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM repayments WHERE group_id = $1', [group.id])).rows[0].n, 0);
  } finally {
    await blocker.query('SELECT pg_advisory_unlock_all()');
    blocker.release();
    await Promise.allSettled([deletion, bill, repayment]);
    await pool.query('DROP TRIGGER pause_group_delete ON groups; DROP FUNCTION pause_group_delete()');
  }
});

test('listed pending actions match the requester’s Home actions across groups and members', async () => {
  const first = await create();
  const second = await create();
  const empty = await create();
  const invitation = (await json(await api(`/groups/${first.id}/invitation`))).path.split('/').at(-1);
  await json(await api('/groups/join', 'bob-token', 'POST', { token: invitation }));
  const ids = await pool.query<{ id: string; display_name: string }>('SELECT id, display_name FROM users');
  const alice = ids.rows.find(row => row.display_name === 'Alice')!.id;
  const bob = ids.rows.find(row => row.display_name === 'Bob')!.id;
  const addShare = async (groupId: string, userId: string, mode: string, amount: number | null) => {
    const billId = crypto.randomUUID();
    await pool.query(`INSERT INTO bills (id, group_id, initiator_id, request_id, request_payload, title, purchase_date, total_cents, mode)
      VALUES ($1, $2, $3, $4, '{}', 'Groceries', '2026-09-01', 1000, $5)`,
    [billId, groupId, alice, crypto.randomUUID(), mode]);
    await pool.query('INSERT INTO bill_shares (bill_id, user_id, amount_cents) VALUES ($1, $2, $3)', [billId, userId, amount]);
  };
  await addShare(first.id, alice, 'manual', null);
  await addShare(first.id, bob, 'items', 200);
  await addShare(second.id, alice, 'items', null);
  await pool.query(`INSERT INTO repayments (group_id, sender_id, recipient_id, request_id, amount_cents)
    VALUES ($1, $2, $3, $4, 500), ($1, $3, $2, $5, 250)`,
  [first.id, bob, alice, crypto.randomUUID(), crypto.randomUUID()]);
  await pool.query(`INSERT INTO receipt_drafts (id, group_id, initiator_id, data, processing_status, processing_started_at)
    VALUES ($1, $2, $3, '{"title":"Draft","totalCents":1000}', 'ready', null),
      ($4, $7, $5, '{"title":"Other"}', 'fallback', null),
      ($6, $2, $3, '{"title":"Processing"}', 'processing', now())`,
  [crypto.randomUUID(), second.id, alice, crypto.randomUUID(), bob, crypto.randomUUID(), first.id]);
  for (const [token, expected] of [
    ['alice-token', [[first.id, 2], [second.id, 2], [empty.id, 0]]],
    ['bob-token', [[first.id, 3]]],
    ['carol-token', []],
  ] as const) {
    const listed = (await json(await api('/groups', token))).groups as { id: string; pendingActionCount: number }[];
    const actions = (await json(await api('/attention', token))).actions as { groupId: string }[];
    assert.deepEqual(listed.map(group => [group.id, group.pendingActionCount]).sort(), [...expected].sort());
    for (const group of listed)
      assert.equal(group.pendingActionCount, actions.filter(action => action.groupId === group.id).length);
  }
});

async function stream(path: string, token: string) {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api${path}`, {
    headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  const frames: string[] = [];
  const reader = response.body!.getReader();
  const reading = (async () => {
    let buffer = '';
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          frames.push(buffer.slice(0, end));
          buffer = buffer.slice(end + 2);
        }
      }
    } catch (error) { if (!controller.signal.aborted) throw error; }
    finally { reader.releaseLock(); }
  })();
  const changes = () => frames.filter(frame => frame.startsWith('event: changed')).length;
  return { frames, changes, async close() { controller.abort(); await reading; } };
}
async function eventually(check: () => boolean | Promise<boolean>, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, 'Expected condition before deadline');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
type Named = { id: string; displayName: string };
const memberNames = async (groupId: string, token = 'alice-token') =>
  ((await json(await api(`/groups/${groupId}`, token))).group.members as Named[]).map(member => member.displayName);

test('displayed names prefer the Clerk Profile name, then the Username, then Member', async () => {
  await setProfile('user_test_alice', { username: '111wsm', firstName: 'Simian', lastName: 'Wang' });
  await setProfile('user_test_bob', { username: null, firstName: ' Bob ', lastName: 'Builder' });
  await setProfile('user_test_carol', { username: '  ', firstName: null, lastName: ' ' });
  const group = await create();
  await inviteMember(group.id);
  await inviteMember(group.id, 'carol-token');
  assert.deepEqual(await memberNames(group.id, 'bob-token'), ['Simian Wang', 'Bob Builder', 'Member']);
  const listed = (await json(await api('/groups', 'carol-token'))).groups[0];
  assert.equal(listed.ownerName, 'Simian Wang');
  assert.deepEqual(listed.memberPreview.map((member: Named) => member.displayName), ['Simian Wang', 'Bob Builder', 'Member']);
  for (const [profile, expected] of [
    [{ username: ' builder ', firstName: '', lastName: ' \t ' }, 'builder'],
    [{ username: 'builder', firstName: ' 王思民 ', lastName: '' }, '王思民'],
    [{ username: 'builder', firstName: ' ', lastName: ' Builder ' }, 'Builder'],
    [{ username: '', firstName: '', lastName: '' }, 'Member'],
    [{ username: null, firstName: null, lastName: null }, 'Member'],
  ] as const) {
    await setProfile('user_test_bob', profile);
    await json(await api('/me/profile', 'bob-token', 'POST'));
    assert.equal((await memberNames(group.id))[1], expected);
  }
});

test('a saved Clerk edit renames the member in every group after it is stored, notifying only those groups', async () => {
  const shared = await create();
  await inviteMember(shared.id);
  const other = await create();
  await inviteMember(other.id, 'carol-token');
  const unrelated = await create('member-1-token');
  const deleted = await create();
  await inviteMember(deleted.id);
  await json(await api(`/groups/${deleted.id}`, 'alice-token', 'DELETE'));
  const watchers = await Promise.all([
    stream(`/groups/${shared.id}/events`, 'bob-token'),
    stream(`/groups/${other.id}/events`, 'carol-token'),
    stream(`/groups/${unrelated.id}/events`, 'member-1-token'),
    ...['alice-token', 'bob-token', 'carol-token', 'member-1-token'].map(token => stream('/me/events', token)),
  ]);
  const [sharedGroup, otherGroup, unrelatedGroup, aliceHome, bobHome, carolHome, outsiderHome] = watchers;
  try {
    await eventually(() => watchers.every(watcher => watcher.frames.some(frame => frame.startsWith('event: ready\n'))));
    // A save that leaves the displayed name unchanged notifies no one.
    assert.deepEqual(await json(await api('/me/profile', 'alice-token', 'POST', {})), { displayName: 'Alice', changed: false });

    await setProfile('user_test_alice', { username: '111wsm', firstName: 'Simian', lastName: 'Wang' });
    // The name comes from Clerk, never the request: a forged body renames no one.
    const saved = await json(await api('/me/profile', 'alice-token', 'POST', {
      displayName: 'Mallory', username: 'mallory', clerkUserId: 'user_test_bob',
    }));
    assert.deepEqual(saved, { displayName: 'Simian Wang', changed: true });
    await eventually(() => [sharedGroup, otherGroup, aliceHome, bobHome, carolHome].every(watcher => watcher!.changes() === 1));
    assert.deepEqual(await memberNames(shared.id, 'bob-token'), ['Simian Wang', 'Bob']);
    assert.deepEqual(await memberNames(other.id, 'carol-token'), ['Simian Wang', 'Carol']);
    assert.deepEqual((await json(await api('/groups', 'bob-token'))).groups[0].memberPreview
      .map((member: Named) => member.displayName), ['Simian Wang', 'Bob']);
    // Renaming grants nothing: outsiders hear nothing and the deleted group stays gone.
    for (const token of ['alice-token', 'bob-token']) await json(await api(`/groups/${deleted.id}`, token), 404);
    await json(await api(`/groups/${shared.id}`, 'member-1-token'), 404);

    // Removing the Profile name falls back to the Username; repeating the save changes nothing.
    await setProfile('user_test_alice', { username: '111wsm', firstName: '', lastName: ' ' });
    assert.deepEqual(await json(await api('/me/profile', 'alice-token', 'POST')), { displayName: '111wsm', changed: true });
    assert.deepEqual(await json(await api('/me/profile', 'alice-token', 'POST')), { displayName: '111wsm', changed: false });
    await eventually(() => bobHome!.changes() === 2 && sharedGroup!.changes() === 2);
    assert.deepEqual(await memberNames(shared.id, 'bob-token'), ['111wsm', 'Bob']);
    // Wait for any stray notification before checking the uninvolved streams.
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(bobHome!.changes(), 2);
    assert.equal(unrelatedGroup!.changes(), 0);
    assert.equal(outsiderHome!.changes(), 0);
  } finally { await Promise.all(watchers.map(watcher => watcher.close())); }
});

test('the member event stream requires an authenticated user', async () => {
  assert.equal((await api('/me/events', 'unknown')).status, 401);
  assert.equal((await api('/me/profile', 'unknown', 'POST')).status, 401);
});

test('a member stream reconnecting after a missed rename reports a new names version', async () => {
  const group = await create();
  await inviteMember(group.id);
  const version = async (token: string) => {
    const watching = await stream('/me/events', token);
    try {
      await eventually(() => watching.frames.length > 0);
      return JSON.parse(watching.frames[0]!.match(/^data: (.*)$/m)![1]!).version as string;
    } finally { await watching.close(); }
  };
  const [bob, outsider] = [await version('bob-token'), await version('carol-token')];
  assert.equal(await version('bob-token'), bob);
  // Alice renames while Bob and Carol are disconnected.
  await setProfile('user_test_alice', { username: '111wsm' });
  await json(await api('/me/profile', 'alice-token', 'POST'));
  assert.notEqual(await version('bob-token'), bob);
  assert.equal(await version('carol-token'), outsider);
});

test('initial synchronization corrects stale cached names of members without a session', async () => {
  const group = await create();
  await inviteMember(group.id);
  await inviteMember(group.id, 'carol-token');
  await pool.query(`UPDATE users SET display_name = 'Old Bob' WHERE clerk_user_id = 'user_test_bob'`);
  assert.deepEqual(await memberNames(group.id), ['Alice', 'Old Bob', 'Carol']);
  await setProfile('user_test_bob', { username: 'builder', firstName: 'Bob', lastName: 'Builder' });
  // Carol has removed every Clerk name field since she was cached.
  await setProfile('user_test_carol', { username: null, firstName: null, lastName: null });
  const watching = await stream(`/groups/${group.id}/events`, 'alice-token');
  try {
    await eventually(() => watching.frames.length === 1);
    // Bob and Carol never sign in or edit again.
    await clerk('sync-profiles', 'profiles-synced');
    // Each renamed member is stored and announced on their own.
    await eventually(() => watching.changes() === 2);
    assert.deepEqual(await memberNames(group.id), ['Alice', 'Bob Builder', 'Member']);
    await clerk('sync-profiles', 'profiles-synced');
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(watching.changes(), 2);
  } finally { await watching.close(); }
});

test('a slow synchronization pass neither delays nor overwrites a member’s newer edit', async () => {
  const group = await create();
  await inviteMember(group.id);
  await clerk('hold-profiles', 'holding-profiles');
  // The pass reads Bob's old fields from Clerk, then stalls before storing them.
  const pass = clerk('sync-profiles', 'profiles-synced');
  await waitForProcessMessage('profiles-held');
  await setProfile('user_test_bob', { username: 'builder' });
  assert.deepEqual(await json(await api('/me/profile', 'bob-token', 'POST')), { displayName: 'builder', changed: true });
  assert.deepEqual(await memberNames(group.id), ['Alice', 'builder']);
  child!.send('release-profiles');
  await pass;
  assert.deepEqual(await memberNames(group.id), ['Alice', 'builder']);
});

test('a name read from Clerk before the stored one is never written, even by another process', async () => {
  const group = await create();
  await inviteMember(group.id);
  const now = Date.now();
  await setProfile('user_test_bob', { username: 'builder', updatedAt: now + 2_000 });
  assert.deepEqual(await json(await api('/me/profile', 'bob-token', 'POST')), { displayName: 'builder', changed: true });
  // A fresh process remembers nothing; only the database knows which read is newer.
  await stopServer();
  await startServer();
  await setProfile('user_test_bob', { username: 'old-handle', updatedAt: now + 1_000 });
  await clerk('sync-profiles', 'profiles-synced');
  assert.deepEqual(await memberNames(group.id), ['Alice', 'builder']);
  // Clerk data saved after the stored name still replaces it.
  await setProfile('user_test_bob', { username: 'newer-handle', updatedAt: now + 3_000 });
  await clerk('sync-profiles', 'profiles-synced');
  assert.deepEqual(await memberNames(group.id), ['Alice', 'newer-handle']);
});

test('a renamed member without an active group still hears of their own rename', async () => {
  await json(await api('/groups', 'member-2-token'));
  const own = await stream('/me/events', 'member-2-token');
  try {
    await eventually(() => own.frames.length === 1);
    await setProfile('user_test_member_2', { username: 'loner' });
    assert.deepEqual(await json(await api('/me/profile', 'member-2-token', 'POST')), { displayName: 'loner', changed: true });
    await eventually(() => own.changes() === 1);
  } finally { await own.close(); }
});

test('an hourly pass stalled on one member does not hold up another member’s own rename', async () => {
  const group = await create();
  await inviteMember(group.id);
  await inviteMember(group.id, 'carol-token');
  // Carol has edited her account, so the pass saves her; it stalls there, after Bob.
  await setProfile('user_test_carol', { firstName: 'Carol', lastName: 'Lee' });
  let blocker: PoolClient | undefined;
  let pass: Promise<void> | undefined;
  // Setup inside the try: a trigger left behind would stall every later update of Carol.
  try {
    await pool.query(`CREATE FUNCTION pause_carol_name() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.clerk_user_id = 'user_test_carol' THEN PERFORM pg_advisory_xact_lock(7206); END IF; RETURN NEW; END; $$;
      CREATE TRIGGER pause_carol_name BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION pause_carol_name();`);
    blocker = await pool.connect();
    await blocker.query('SELECT pg_advisory_lock(7206)');
    pass = clerk('sync-profiles', 'profiles-synced');
    await eventually(async () => (await pool.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event = 'advisory' AND datname = current_database()`)).rows[0].n === 1, 5_000);
    await setProfile('user_test_bob', { username: 'builder' });
    const saved = await fetch(`${baseUrl}/api/me/profile`, {
      method: 'POST', headers: { Authorization: 'Bearer bob-token' }, signal: AbortSignal.timeout(3_000),
    });
    assert.deepEqual(await json(saved), { displayName: 'builder', changed: true });
  } finally {
    await blocker?.query('SELECT pg_advisory_unlock_all()');
    blocker?.release();
    await pass;
    await pool.query('DROP TRIGGER IF EXISTS pause_carol_name ON users; DROP FUNCTION IF EXISTS pause_carol_name()');
  }
  assert.deepEqual(await memberNames(group.id), ['Alice', 'builder', 'Carol Lee']);
});

test('a first cached name keeps its Clerk version, so a lagging pass cannot replace it', async () => {
  await setProfile('user_test_member_3', { username: 'first-handle' });
  await json(await api('/me', 'member-3-token'));
  await clerk('hold-profiles', 'holding-profiles');
  // The pass reads the first handle, then stalls before storing it.
  const pass = clerk('sync-profiles', 'profiles-synced');
  await waitForProcessMessage('profiles-held');
  await setProfile('user_test_member_3', { username: 'second-handle' });
  // Opening groups caches the newer name for the first time.
  const group = await create('member-3-token');
  child!.send('release-profiles');
  await pass;
  assert.deepEqual(await memberNames(group.id, 'member-3-token'), ['second-handle']);
});

// Fixture setup models the pre-release schema; the release runs its real migrator.
async function runReleaseMigrations() {
  assert.ok(container);
  const migration = fork(new URL('../src/migrate.ts', import.meta.url), {
    execArgv: ['--import=tsx'],
    env: { PATH: process.env.PATH, DATABASE_URL: container.getConnectionUri() },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const [code] = await once(migration, 'exit');
  assert.equal(code, 0);
}

test('release rewrites unchanged Clerk names once and notifies open group and member views', async () => {
  const updatedAt = Date.now();
  const current = { username: 'builder', firstName: 'Bob', lastName: 'Builder', updatedAt };
  await setProfile('user_test_bob', current);
  const group = await create();
  await inviteMember(group.id);
  // The old release cached the Username from exactly the same Clerk data.
  await pool.query("UPDATE users SET display_name = 'builder' WHERE clerk_user_id = 'user_test_bob'");
  assert.deepEqual(await memberNames(group.id), ['Alice', 'builder']);
  const watchers = await Promise.all([
    stream(`/groups/${group.id}/events`, 'alice-token'),
    stream('/me/events', 'alice-token'), stream('/me/events', 'bob-token'),
  ]);
  try {
    await eventually(() => watchers.every(watcher => watcher.frames.length === 1));
    const journal = JSON.parse(await readFile('./drizzle/meta/_journal.json', 'utf8')) as {
      entries: { tag: string; when: number }[];
    };
    const rewrite = journal.entries.find(entry => entry.tag === '0020_profile_name_rule');
    await pool.query('ALTER TABLE users DROP COLUMN IF EXISTS display_name_version, DROP COLUMN IF EXISTS username');
    if (rewrite) await pool.query('DELETE FROM drizzle.__drizzle_migrations WHERE created_at >= $1', [rewrite.when]);
    await runReleaseMigrations();
    // Pending rows still reject Clerk data older than their cached version.
    await setProfile('user_test_bob', { firstName: 'Older Bob', updatedAt: updatedAt - 1 });
    await clerk('sync-profiles', 'profiles-synced');
    assert.deepEqual(await memberNames(group.id), ['Alice', 'builder']);
    // No Clerk edit or sign-in: the startup pass reads the unchanged profile.
    await setProfile('user_test_bob', current);
    await clerk('sync-profiles', 'profiles-synced');
    assert.deepEqual(await memberNames(group.id), ['Alice', 'Bob Builder']);
    await eventually(() => watchers.every(watcher => watcher.changes() === 1));
    // Rerunning migrations and sync must not force a second equal-version write.
    await runReleaseMigrations();
    await setProfile('user_test_bob', { firstName: 'Unexpected', updatedAt });
    await clerk('sync-profiles', 'profiles-synced');
    assert.deepEqual(await memberNames(group.id), ['Alice', 'Bob Builder']);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.ok(watchers.every(watcher => watcher.changes() === 1));
  } finally { await Promise.all(watchers.map(watcher => watcher.close())); }
  // The once-only marker survives API restarts.
  await stopServer();
  await startServer();
  await setProfile('user_test_bob', { firstName: 'Unexpected', updatedAt });
  await clerk('sync-profiles', 'profiles-synced');
  assert.deepEqual(await memberNames(group.id), ['Alice', 'Bob Builder']);
});

test('Usernames disambiguate current full names only within each group and change live', async () => {
  await setProfile('user_test_alice', { username: 'alice-handle', firstName: 'Alex', lastName: 'Friend' });
  await setProfile('user_test_bob', { username: 'bob-handle', firstName: ' alex ', lastName: 'FRIEND ' });
  await setProfile('user_test_carol', { username: 'carol-handle', firstName: 'Alex', lastName: 'Other' });
  const group = await create();
  await inviteMember(group.id);
  await inviteMember(group.id, 'carol-token');
  const other = await create();
  await inviteMember(other.id, 'carol-token');
  // Cached names can include surrounding whitespace from an older resolver.
  await pool.query("UPDATE users SET display_name = '  Alex Friend  ' WHERE clerk_user_id = 'user_test_alice'");
  const members = async (id: string) => (await json(await api(`/groups/${id}`))).group.members;
  assert.deepEqual((await members(group.id)).map((m: { username?: string }) => m.username), ['alice-handle', 'bob-handle', undefined]);
  assert.ok((await members(other.id)).every((m: object) => !('username' in m)));
  const listed = (await json(await api('/groups'))).groups;
  assert.equal(listed.find((g: { id: string }) => g.id === group.id).memberPreview[0].username, 'alice-handle');
  assert.equal(listed.find((g: { id: string }) => g.id === group.id).ownerUsername, 'alice-handle');
  assert.ok(!('ownerUsername' in listed.find((g: { id: string }) => g.id === other.id)));
  const watcher = await stream(`/groups/${group.id}/events`, 'alice-token');
  try {
    await eventually(() => watcher.frames.length === 1);
    await setProfile('user_test_bob', { username: 'new-bob', firstName: 'alex', lastName: 'FRIEND' });
    assert.equal((await json(await api('/me/profile', 'bob-token', 'POST'))).changed, true);
    await eventually(() => watcher.changes() === 1);
    assert.equal((await members(group.id))[1].username, 'new-bob');
    await setProfile('user_test_bob', { username: 'new-bob', firstName: 'Robert' });
    await json(await api('/me/profile', 'bob-token', 'POST'));
    await eventually(() => watcher.changes() === 2);
    assert.ok((await members(group.id)).every((m: object) => !('username' in m)));
  } finally { await watcher.close(); }
});

test('an unchanged account from the previous release gets its Username without signing in', async () => {
  const updatedAt = Date.now();
  await setProfile('user_test_alice', { username: 'alex-one', firstName: 'Alex', updatedAt });
  await setProfile('user_test_bob', { username: 'alex-two', firstName: 'Alex', updatedAt });
  const group = await create();
  await inviteMember(group.id);
  await pool.query('UPDATE users SET display_name_version = 1, username = NULL');
  await setProfile('user_test_bob', { username: 'stale', firstName: 'Alex', updatedAt: updatedAt - 1 });
  await clerk('sync-profiles', 'profiles-synced');
  assert.equal((await json(await api(`/groups/${group.id}`))).group.members[1].username, undefined);
  await setProfile('user_test_bob', { username: 'alex-two', firstName: 'Alex', updatedAt });
  await clerk('sync-profiles', 'profiles-synced');
  const members = (await json(await api(`/groups/${group.id}`))).group.members;
  assert.deepEqual(members.map((m: { username?: string }) => m.username), ['alex-one', 'alex-two']);
  for (const version of [updatedAt, updatedAt - 1]) {
    await setProfile('user_test_bob', { username: 'wrong', firstName: 'Alex', updatedAt: version });
    await clerk('sync-profiles', 'profiles-synced');
    assert.equal((await json(await api(`/groups/${group.id}`))).group.members[1].username, 'alex-two');
  }
});

test('member lists and pickers exclude former-member collisions while bill and ledger history keeps them live', async () => {
  await setProfile('user_test_alice', { username: 'alex-one', firstName: 'Alex' });
  await setProfile('user_test_bob', { username: 'alex-two', firstName: 'Alex' });
  const group = await create();
  await inviteMember(group.id);
  const members = (await json(await api(`/groups/${group.id}`))).group.members;
  const bill = (await json(await api(`/groups/${group.id}/bills`, 'alice-token', 'POST', {
    requestId: crypto.randomUUID(), title: 'History', purchaseDate: '2026-10-01', timeZone: 'America/Toronto', notes: '', totalCents: 100,
    participantIds: members.map((m: { id: string }) => m.id),
  }), 201)).bill;
  // Both people remain named in a completed bill; Bob owes nothing and can leave.
  await json(await api(`/bills/${bill.id}/share`, 'alice-token', 'POST', {
    amountCents: 100, revision: bill.revision, expectedAmountCents: null,
  }));
  const completed = (await json(await api(`/bills/${bill.id}/share`, 'bob-token', 'POST', {
    amountCents: 0, revision: bill.revision, expectedAmountCents: null,
  }))).bill;
  assert.ok(completed.completedAt);
  await json(await api(`/groups/${group.id}/leave`, 'bob-token', 'POST', {}));
  // Group detail supplies both the member list and the bill participant pickers.
  const detail = (await json(await api(`/groups/${group.id}`))).group;
  assert.deepEqual(detail.members.map((m: { id: string }) => m.id), [members[0].id]);
  assert.ok(!('username' in detail.members[0]));
  assert.ok(!('ownerUsername' in detail));
  const listed = (await json(await api('/groups'))).groups[0];
  assert.deepEqual(listed.memberPreview.map((m: { id: string; displayName: string }) => ({ id: m.id, displayName: m.displayName })),
    [{ id: members[0].id, displayName: 'Alex' }]);
  assert.ok(!('username' in listed.memberPreview[0]));
  assert.ok(!('ownerUsername' in listed));
  const read = async () => json(await api(`/groups/${group.id}/bills`));
  let snapshot = await read();
  assert.deepEqual(snapshot.ledger.entries.map((entry: { id: string }) => entry.id), [bill.id]);
  assert.equal(snapshot.ledger.members[0].username, 'alex-one');
  assert.equal(snapshot.ledger.formerMembers[0].username, 'alex-two');
  for (const path of [`/groups/${group.id}/bills`, `/bills/${bill.id}`]) {
    const result = await json(await api(path));
    const record = result.bill ?? result.bills[0];
    assert.deepEqual(record.participants.map((p: { username?: string }) => p.username),
      record.participants.map((p: { userId: string }) => p.userId === members[0].id ? 'alex-one' : 'alex-two'));
  }
  const watcher = await stream(`/groups/${group.id}/events`, 'alice-token');
  try {
    await eventually(() => watcher.frames.length === 1);
    await setProfile('user_test_bob', { username: 'alex-two', firstName: 'Robert' });
    await json(await api('/me/profile', 'bob-token', 'POST'));
    await eventually(() => watcher.changes() === 1);
    snapshot = await read();
    assert.ok([...snapshot.ledger.members, ...snapshot.ledger.formerMembers, ...snapshot.bills[0].participants]
      .every((m: object) => !('username' in m)));
  } finally { await watcher.close(); }
});

test('repayment attention uses the same group-specific collision scope', async () => {
  await setProfile('user_test_alice', { username: 'alice-handle', firstName: 'Alex' });
  await setProfile('user_test_bob', { username: 'bob-handle', firstName: 'Alex' });
  const group = await create();
  await inviteMember(group.id);
  const other = await create();
  await inviteMember(other.id, 'carol-token');
  for (const id of [group.id, other.id]) {
    const recipientId = (await json(await api(`/groups/${id}`))).group.members[1].id;
    await json(await api(`/groups/${id}/repayments`, 'alice-token', 'POST', { requestId: crypto.randomUUID(), recipientId, amountCents: 100 }), 201);
  }
  assert.equal((await json(await api('/attention', 'bob-token'))).actions[0].senderUsername, 'alice-handle');
  assert.ok(!('senderUsername' in (await json(await api('/attention', 'carol-token'))).actions[0]));
});
