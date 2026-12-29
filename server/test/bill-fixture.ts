import assert from "node:assert/strict";
import { after, before, beforeEach } from "node:test";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { startDatabaseProxy, type DatabaseProxy } from "./database-proxy.js";

// Node runs each test file in its own process. Each importer gets its own
// database, proxy and API child, including across server restarts.
let container: StartedPostgreSqlContainer | undefined;
// The API reaches PostgreSQL through the proxy; the suite's own pool connects
// directly, so test reads and setup never count as API traffic.
export let proxy: DatabaseProxy | undefined;
export let pool: Pool;
export let child: ChildProcess | undefined;
let baseUrl: string;
export const scanLogs: string[] = [];

export async function startServer() {
  assert.ok(container && proxy);
  // Never read .env or use the developer's DATABASE_URL in this suite.
  const processUnderTest = fork(
    new URL("./server-process.ts", import.meta.url),
    {
      execArgv: ["--import=tsx"],
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: proxy.url(container.getConnectionUri()),
      },
      stdio: ["ignore", "pipe", "inherit", "ipc"],
    },
  );
  let output = '';
  processUnderTest.stdout!.on('data', (chunk: Buffer) => {
    process.stdout.write(chunk);
    output += chunk.toString();
    let newline;
    while ((newline = output.indexOf('\n')) >= 0) {
      const line = output.slice(0, newline);
      if (line.startsWith('Receipt scan ')) scanLogs.push(line.slice('Receipt scan '.length));
      output = output.slice(newline + 1);
    }
  });
  child = processUnderTest;
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Test server startup timed out")),
      30_000,
    );
    processUnderTest.once("message", (message) => {
      clearTimeout(timer);
      if (typeof message !== "number") reject(new Error("Invalid server port"));
      else resolve(message);
    });
    processUnderTest.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Test server exited before startup: ${code}`));
    });
    processUnderTest.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  baseUrl = `http://127.0.0.1:${port}`;
}

export async function stopServer() {
  const running = child;
  child = undefined;
  if (!running || running.exitCode !== null || running.signalCode !== null)
    return;
  const exited = once(running, "exit");
  const timer = setTimeout(() => running.kill("SIGKILL"), 5_000);
  running.kill("SIGTERM");
  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
}

before(
  async () => {
    container = await new PostgreSqlContainer("postgres:17.6-alpine").start();
    pool = new Pool({ connectionString: container.getConnectionUri() });
    // Apply the committed migration history, rather than creating a test-only schema.
    await migrate(drizzle(pool), { migrationsFolder: "./drizzle" });
    proxy = await startDatabaseProxy(container.getHost(), container.getPort());
    await startServer();
  },
  { timeout: 120_000 },
);

after(async () => {
  try {
    await stopServer();
  } finally {
    try {
      proxy?.close();
      await pool?.end();
    } finally {
      await container?.stop();
    }
  }
});

beforeEach(async () => {
  // Clear only this suite's isolated database, including dependent bill tables.
  await pool.query(
    "TRUNCATE TABLE note_photos, item_claims, bill_items, receipt_evidence, receipt_photos, receipt_drafts, repayments, bill_shares, bills, group_members, groups, users",
  );
  await clerk("reset-profiles", "profiles-reset");
});

// Controls the test server's Clerk account fields, as Clerk itself would hold them.
export async function clerk(message: unknown, reply: string) {
  const replied = new Promise<void>((resolve) => {
    const received = (response: unknown) => {
      if (response !== reply) return;
      child!.off("message", received);
      resolve();
    };
    child!.on("message", received);
  });
  child!.send(message as string);
  await replied;
}

export async function api(
  path: string,
  token = "alice-token",
  method = "GET",
  body?: unknown,
) {
  // Legacy scenarios use the current view; explicit revision bodies exercise stale clients.
  if (
    method === "POST" &&
    path.endsWith("/share") &&
    body &&
    typeof body === "object" &&
    !("revision" in body)
  ) {
    const response = await api(path.slice(0, -6), token);
    const current = response.ok ? (await response.json()).bill : null;
    const own = current?.participants.find(
      (p: { isCurrentUser: boolean }) => p.isCurrentUser,
    );
    body = {
      ...body,
      revision: current?.revision ?? 1,
      expectedAmountCents: own?.amountCents ?? null,
    };
  }
  return fetch(`${baseUrl}/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
}

export async function json(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  return response.json();
}

export async function create(
  token = "alice-token",
  icon = { type: "unicode", value: "👨‍👩‍👧‍👦" },
) {
  return (
    await json(
      await api("/groups", token, "POST", { name: " Costco ", icon }),
      201,
    )
  ).group;
}

export async function setup(all = true) {
  const group = await create();
  const invite = await json(await api(`/groups/${group.id}/invitation`));
  const token = invite.path.split("/").at(-1);
  await json(await api("/groups/join", "bob-token", "POST", { token }));
  if (all)
    await json(await api("/groups/join", "carol-token", "POST", { token }));
  const detail = (await json(await api(`/groups/${group.id}`))).group;
  const ids = Object.fromEntries(
    detail.members.map((m: { displayName: string; id: string }) => [
      m.displayName,
      m.id,
    ]),
  );
  const draft = {
    requestId: crypto.randomUUID(),
    title: " Costco run ",
    purchaseDate: "2026-01-01",
    timeZone: "America/Toronto",
    notes: "Snacks",
    totalCents: 10000,
    participantIds: Object.values(ids),
  };
  return { group, ids, draft, path: `/groups/${group.id}/bills` };
}

export async function billCreate(path: string, draft: unknown, status = 201) {
  return (await json(await api(path, "alice-token", "POST", draft), status))
    .bill;
}

export async function stream(groupId: string, token = 'bob-token') {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/groups/${groupId}/events`, {
    headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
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
  return { frames, reading, async close() { controller.abort(); await reading; } };
}

export async function eventually(check: () => boolean | Promise<boolean>, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, 'Expected stream event before deadline');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

export async function modelControl(message: string, expected: string) {
  const response = once(child!, 'message');
  child!.send(message);
  assert.equal((await response)[0], expected);
}

export async function releaseHeldModel() {
  const release = once(child!, 'message');
  child!.send('release-model');
  assert.equal((await release)[0], 'model-released');
}

export async function scannedDraft() {
  const { group, draft } = await setup(false);
  const { requestId: _requestId, ...fields } = draft;
  const id = crypto.randomUUID();
  const sharp = (await import('sharp')).default;
  const photoBase64 = (await sharp({ create: { width: 30, height: 60, channels: 3, background: 'white' } }).png().toBuffer()).toString('base64');
  const data = { ...fields, mode: 'items', items: [] };
  const saved = (await json(await api(`/groups/${group.id}/receipt-drafts/${id}`, 'alice-token', 'PUT', { revision: 0, data, photoBase64 }))).draft;
  return { group, id, data, photoBase64, saved };
}

export async function awaitModelDraft(id: string, timeout = 3_000) {
  let current: any;
  await eventually(async () => {
    current = (await json(await api(`/receipt-drafts/${id}`))).draft;
    return current.processingStatus !== 'processing';
  }, timeout);
  return current;
}

// The model answers, after holding for answerAfterMs, while PostgreSQL
// refuses connections, so the completion write fails. Returns once the draft
// is confirmed to be still processing.
export async function interruptCompletion(answerAfterMs = 0, outage: 'refusing' | 'stalled' = 'refusing') {
  const { group, id, saved } = await scannedDraft();
  await modelControl('recorded-evidence', 'recorded-evidence-ready');
  await modelControl('hold-model', 'holding-model');
  const held = once(child!, 'message');
  const scanned = (await json(await api(`/receipt-drafts/${id}/extract`, 'alice-token', 'POST', { revision: saved.revision }))).draft;
  assert.equal((await held)[0], 'model-held');
  const answerAt = new Date(scanned.processingStartedAt).getTime() + answerAfterMs;
  await new Promise(resolve => setTimeout(resolve, Math.max(0, answerAt - Date.now())));
  // Opened late: a stream lasts at most 30 seconds.
  const watching = await stream(group.id);
  await eventually(() => watching.frames.some(frame => frame.includes('event: ready')));
  const events = () => watching.frames.filter(frame => frame.includes('event: changed')).length;
  const eventsBefore = events();
  proxy!.set(outage);
  await releaseHeldModel();
  // Long enough for the first write and a retry to fail.
  await new Promise(resolve => setTimeout(resolve, 2_500));
  const row = async () => (await pool.query('SELECT processing_status, revision FROM receipt_drafts WHERE id = $1', [id])).rows[0];
  assert.equal((await row()).processing_status, 'processing');
  return { id, scanned, watching, row, settled: () => events() > eventsBefore };
}

export async function settleAfterOutage(interrupted: Awaited<ReturnType<typeof interruptCompletion>>, status: string, withinMs = 5_000) {
  const { id, scanned, watching, row, settled } = interrupted;
  try {
    await eventually(async () => (await row()).processing_status !== 'processing', withinMs);
    assert.equal((await row()).processing_status, status);
    assert.equal((await row()).revision, scanned.revision + 1);
    await eventually(settled);
    const draft = (await json(await api(`/receipt-drafts/${id}`))).draft;
    assert.equal(draft.revision, scanned.revision + 1);
    return draft;
  } finally {
    await watching.close();
    await modelControl('recorded-evidence-off', 'recorded-evidence-stopped');
  }
}
