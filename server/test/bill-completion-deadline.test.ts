import assert from "node:assert/strict";
import { test } from "node:test";
import {
  child,
  interruptCompletion,
  proxy,
  settleAfterOutage,
} from "./bill-fixture.js";

test('a model answer whose completion is retried past the 40-second deadline falls back', { timeout: 70_000 }, async () => {
  const interrupted = await interruptCompletion(36_000);
  try {
    const deadline = new Date(interrupted.scanned.processingStartedAt).getTime() + 40_000;
    await new Promise(resolve => setTimeout(resolve, deadline - Date.now() + 500));
    assert.equal((await interrupted.row()).processing_status, 'processing');
    proxy!.set('up');
    const draft = await settleAfterOutage(interrupted, 'fallback');
    assert.ok(draft.data.items.every((item: { taxable: boolean; taxNotChecked: boolean }) => item.taxable && item.taxNotChecked));
  } finally {
    proxy!.set('up');
    child!.send('release-model');
  }
  await new Promise(resolve => setTimeout(resolve, 2_500));
  assert.equal(await proxy!.trafficDuring(4_000), 0);
});
