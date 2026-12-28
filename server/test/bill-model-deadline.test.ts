import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import {
  api,
  awaitModelDraft,
  child,
  json,
  modelControl,
  scannedDraft,
} from "./bill-fixture.js";

test('a model still running after 40 seconds falls back and its late answer cannot overwrite the draft', { timeout: 70_000 }, async () => {
  const { id, saved } = await scannedDraft();
  await modelControl('recorded-evidence', 'recorded-evidence-ready');
  await modelControl('hold-model', 'holding-model');
  try {
    const held = once(child!, 'message');
    const scanned = await json(await api(`/receipt-drafts/${id}/extract`, 'alice-token', 'POST', { revision: saved.revision }));
    assert.equal((await held)[0], 'model-held');
    assert.equal(scanned.draft.processingStatus, 'processing');
    const finished = await awaitModelDraft(id, 45_000);
    assert.equal(finished.processingStatus, 'fallback');
    assert.equal(finished.revision, scanned.draft.revision + 1);
    assert.ok(finished.data.items.every((item: { taxable: boolean; taxNotChecked: boolean }) => item.taxable && item.taxNotChecked));
    await modelControl('release-model', 'model-released');
    await new Promise(resolve => setTimeout(resolve, 250));
    const after = (await json(await api(`/receipt-drafts/${id}`))).draft;
    assert.equal(after.revision, finished.revision);
    assert.deepEqual(after.data.items, finished.data.items);
  } finally {
    child!.send('release-model');
    await modelControl('recorded-evidence-off', 'recorded-evidence-stopped');
  }
});
