import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import {
  api,
  child,
  eventually,
  interruptCompletion,
  json,
  modelControl,
  pool,
  proxy,
  scannedDraft,
  settleAfterOutage,
  startServer,
  stopServer,
  stream,
} from "./bill-fixture.js";

test('a near-deadline draft recovers promptly after restart without any draft read', { timeout: 30_000 }, async () => {
  const { group, id, saved } = await scannedDraft();
  await modelControl('recorded-evidence', 'recorded-evidence-ready');
  await modelControl('hold-model', 'holding-model');
  const held = once(child!, 'message');
  const scanned = await json(await api(`/receipt-drafts/${id}/extract`, 'alice-token', 'POST', { revision: saved.revision }));
  assert.equal((await held)[0], 'model-held');
  await stopServer();
  await startServer();
  const watching = await stream(group.id);
  try {
    await eventually(() => watching.frames.some(frame => frame.includes('event: ready')));
    assert.equal((await pool.query('SELECT processing_status FROM receipt_drafts WHERE id = $1', [id])).rows[0].processing_status, 'processing');
    // Simulate a server coming back near the original 40-second deadline. No GET
    // is made until after the restarted server's periodic recovery and SSE event.
    await pool.query("UPDATE receipt_drafts SET processing_started_at = now() - interval '39 seconds' WHERE id = $1", [id]);
    await eventually(async () => (await pool.query('SELECT processing_status FROM receipt_drafts WHERE id = $1', [id])).rows[0].processing_status === 'fallback', 5_000);
    await eventually(() => watching.frames.some(frame => frame.includes('event: changed')));
    const recovered = (await json(await api(`/receipt-drafts/${id}`))).draft;
    assert.equal(recovered.revision, scanned.draft.revision + 1);
    assert.ok(recovered.data.items.every((item: { taxNotChecked: boolean }) => item.taxNotChecked));
  } finally {
    await watching.close();
  }
  // The sweep that settled the draft saw it, so one more sweep runs about two
  // seconds later, finds none and ends recovery.
  await new Promise(resolve => setTimeout(resolve, 3_500));
  assert.equal(await proxy!.trafficDuring(5_000), 0);
});

test('a completion write that fails during a database outage applies the model result once the database returns', async () => {
  const interrupted = await interruptCompletion();
  try {
    proxy!.set('up');
    const draft = await settleAfterOutage(interrupted, 'ready');
    assert.deepEqual(draft.data.items.map((item: { name: string }) => item.name), ['Friendly item 1', 'Friendly item 2', 'Friendly item 3']);
  } finally {
    proxy!.set('up');
    child!.send('release-model');
  }
  // Retries end once the draft settles.
  await new Promise(resolve => setTimeout(resolve, 2_500));
  assert.equal(await proxy!.trafficDuring(4_000), 0);
});

test('a completion write left unanswered by a stalled database is retried on another connection', { timeout: 30_000 }, async () => {
  // The first write's connection stays open but its query is never answered.
  const interrupted = await interruptCompletion(0, 'stalled');
  try {
    proxy!.set('up');
    const draft = await settleAfterOutage(interrupted, 'ready', 12_000);
    assert.deepEqual(draft.data.items.map((item: { name: string }) => item.name), ['Friendly item 1', 'Friendly item 2', 'Friendly item 3']);
  } finally {
    proxy!.set('up');
    child!.send('release-model');
  }
  await new Promise(resolve => setTimeout(resolve, 2_500));
  assert.equal(await proxy!.trafficDuring(4_000), 0);
  // The abandoned attempt's connection dies later; the API keeps serving.
  proxy!.set('refusing');
  proxy!.set('up');
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal((await api(`/receipt-drafts/${interrupted.id}`)).status, 200);
});
