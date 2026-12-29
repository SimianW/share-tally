import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createAzureExtractor, mapAzureAnalysis } from "../src/receipts/providers/azure-receipt.js";
import { RECEIPT_ITEM_CONFIDENCE_THRESHOLD } from "../src/receipts/receipt-needs-check.js";
import {
  extractionDefaults,
  type ExtractedReceipt,
} from "../src/receipts/processing/receipt-extraction.js";
import { draftItemInput, itemInput } from "../src/receipts/receipt-input.js";
import { priceDraft } from "../src/receipts/pricing/receipt-pricing.js";

function receipt(patch: Partial<ExtractedReceipt> = {}): ExtractedReceipt {
  return {
    merchant: "Shop",
    currency: "CAD",
    total: 3.05,
    pricesIncludeTax: false,
    items: Array.from({ length: 3 }, () => ({
      description: "Printed item",
      plainEnglish: null,
      quantity: "1",
      amount: 1,
      discount: null,
      tax: null,
      taxable: null,
    })),
    discountTotal: null,
    taxTotal: 0.05,
    otherCharges: null,
    warnings: [],
    ...patch,
  };
}
test("tax allocation preserves cents and included tax is not charged twice", () => {
  const exclusive = extractionDefaults(receipt());
  assert.deepEqual(
    exclusive.items.map((i) => i.allocatedTaxCents),
    [2, 2, 1],
  );
  assert.deepEqual(
    exclusive.items.map((i) => i.finalCents),
    [102, 102, 101],
  );
  const repriced = priceDraft({
    mode: "items",
    title: "Shop",
    notes: "",
    purchaseDate: "2026-09-16",
    timeZone: "America/Toronto",
    totalCents: exclusive.totalCents,
    participantIds: [],
    receipt: exclusive.receipt,
    items: exclusive.items,
  });
  assert.deepEqual(
    repriced.items.map((i) => [i.allocatedTaxCents, i.finalCents]),
    [
      [2, 102],
      [2, 102],
      [1, 101],
    ],
  );
  const inclusive = extractionDefaults(receipt({ pricesIncludeTax: true }));
  assert.deepEqual(
    inclusive.items.map((i) => i.finalCents),
    [100, 100, 100],
  );
  assert.equal(inclusive.summary?.taxCents, 5);
  assert.equal(inclusive.totalCents, 305);
});
test("missing money stays empty, explicit zero is valid, undefined allocation requires correction", () => {
  const missing = receipt({ total: null });
  missing.items[0]!.amount = null;
  const output = extractionDefaults(missing);
  assert.equal(output.totalCents, null);
  assert.equal(output.items[0]!.amountCents, null);
  assert.equal(output.items[0]!.finalCents, null);
  assert.equal(draftItemInput.safeParse(output.items[0]).success, true);
  assert.equal(itemInput.safeParse(output.items[0]).success, false);
  const zero = receipt({ taxTotal: null });
  zero.items.forEach((i) => {
    i.amount = 0;
  });
  const explicitZero = extractionDefaults(zero);
  assert.equal(draftItemInput.safeParse(explicitZero.items[0]).success, true);
  assert.equal(explicitZero.items[0]!.finalCents, 0);
  zero.taxTotal = 0.01;
  assert.ok(extractionDefaults(zero).items.every((i) => i.finalCents === null));
});
test("discrepancy is never converted into a discount and invalid financial data is rejected", () => {
  const output = extractionDefaults(receipt({ total: 1, taxTotal: null }));
  assert.deepEqual(
    output.items.map((i) => i.discountCents),
    [0, 0, 0],
  );
  assert.equal(
    output.items.reduce((sum, i) => sum + i.finalCents!, 0),
    300,
  );
  assert.throws(() => extractionDefaults(receipt({ total: Infinity })));
  assert.throws(() => extractionDefaults(receipt({ total: -1 })));
});
const env = {
  AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT: "https://azure.example.test",
  AZURE_DOCUMENT_INTELLIGENCE_KEY: "test-only",
};
function recorded(name: string) {
  return JSON.parse(readFileSync(new URL(`./fixtures/azure-receipt/${name}.json`, import.meta.url), "utf8"));
}
function extractorFor(result: object) {
  let calls = 0;
  const request: typeof fetch = async (url, init) => {
    assert.equal(init?.redirect, "error");
    if (++calls === 1) {
      assert.match(String(url), /prebuilt-receipt:analyze\?api-version=2024-11-30/);
      assert.equal(init?.method, "POST");
      return new Response(null, { status: 202, headers: { "operation-location": "https://azure.example.test/results/1" } });
    }
    if (calls === 2) return Response.json({ status: "running" });
    return Response.json({ status: "succeeded", analyzeResult: result });
  };
  return { extract: createAzureExtractor(env, request, async () => {}), calls: () => calls };
}
test("Azure adapter retains recorded evidence without changing prices", async () => {
  const withTax = extractorFor(recorded("azure-525"));
  const result = await withTax.extract(Buffer.from("image"));
  assert.equal(withTax.calls(), 3);
  assert.equal(result.evidence?.countryRegion, "MYS");
  assert.deepEqual(result.evidence?.pages, [{ pageNumber: 1, width: 4961, height: 7016, unit: "pixel" }]);
  assert.deepEqual(extractionDefaults(result).receipt.evidence?.pages, result.evidence?.pages);
  assert.ok(result.evidence?.taxDetails?.length);
  assert.equal(result.evidence.taxDetails[0]?.rate, 0);
  assert.ok(result.items[0]?.evidence?.productCode);
  assert.ok(result.items[0]?.evidence?.descriptionRegions?.[0]?.polygon.length);
  assert.ok(result.items[0]?.evidence?.regions?.[0]?.polygon.length);
  assert.equal(result.items[0]?.evidence?.content, result.items[0]?.description);
  assert.ok(result.rawAnalysis?.documents);
  assert.equal(result.items[0]?.amount, 15.56);
  const withoutTax = await extractorFor(recorded("azure-225")).extract(Buffer.from("image"));
  assert.equal(withoutTax.evidence?.taxDetails, undefined);
  assert.equal(withoutTax.items[0]?.evidence?.unitPrice, 12);
  assert.ok(withoutTax.items[0]?.evidence?.priceConfidence);
  assert.ok(withoutTax.items[0]?.evidence?.unitPriceConfidence);
  assert.ok(withoutTax.items[0]?.evidence?.priceRegions?.length);
  assert.equal(withoutTax.items[0]?.amount, 24);
  const missing = structuredClone(recorded("azure-225"));
  const item = missing.documents[0].fields.Items.valueArray[0].valueObject;
  delete item.Description.confidence;
  delete item.Description.boundingRegions;
  delete item.TotalPrice.confidence;
  delete item.TotalPrice.boundingRegions;
  const noObservations = await extractorFor(missing).extract(Buffer.from("image"));
  assert.equal(noObservations.items[0]?.evidence?.descriptionConfidence, undefined);
  assert.equal(noObservations.items[0]?.evidence?.descriptionRegions, undefined);
  assert.equal(noObservations.items[0]?.evidence?.priceConfidence, undefined);
  assert.equal(noObservations.items[0]?.evidence?.priceRegions, undefined);
  assert.equal(extractionDefaults(noObservations).items[0]?.needsCheck, false);
});
test("recorded Azure shapes mark low description or total-price confidence, not absent observations", () => {
  const recordedResult = structuredClone(recorded("azure-225"));
  const rows = recordedResult.documents[0].fields.Items.valueArray;
  rows[0].valueObject.Description.confidence = RECEIPT_ITEM_CONFIDENCE_THRESHOLD - 0.01;
  rows[1].valueObject.TotalPrice.confidence = RECEIPT_ITEM_CONFIDENCE_THRESHOLD - 0.01;
  rows[2].valueObject.Description.confidence = RECEIPT_ITEM_CONFIDENCE_THRESHOLD;
  delete rows[2].valueObject.TotalPrice.confidence;
  const scanned = mapAzureAnalysis(recordedResult);
  assert.deepEqual(extractionDefaults(scanned).items.map((item) => item.needsCheck), [true, true, false]);
  assert.equal(scanned.items[2]!.evidence!.priceConfidence, undefined);

  delete rows[2].valueObject.TotalPrice.valueCurrency;
  const missingPrice = mapAzureAnalysis(recordedResult);
  assert.equal(extractionDefaults(missingPrice).items[2]?.needsCheck, true);
});

test("Azure discount total preserves both own and receipt-wide discounts through draft pricing", async () => {
  const raw = structuredClone(recorded("costco-coupon.synthetic"));
  raw.documents[0].fields.Items.valueArray.push({
    content: "general coupon -1.00",
    valueObject: { TotalPrice: { valueCurrency: { amount: -1, currencyCode: "CAD" } } },
  });
  raw.documents[0].fields.Subtotal.valueCurrency.amount = 24;
  const extraction = await extractorFor(raw).extract(Buffer.from("image"));
  const draft = extractionDefaults(extraction);
  assert.deepEqual(draft.items.map((item) => item.discountCents), [300, 200]);
  assert.equal(draft.receipt.discountCents, 100);
  assert.equal(draft.receipt.discountFallback, false);
  assert.equal(draft.items.length, 2);
});
test("an amount outside the accepted range is left empty for checking and never fails the scan", async () => {
  const scan = async (change: (fields: any) => void) => {
    const raw = structuredClone(recorded("costco-coupon.synthetic"));
    const fields = raw.documents[0].fields;
    fields.TotalTax = { valueCurrency: { amount: 1.3, currencyCode: "CAD" } };
    change(fields);
    const { warnings, ...draft } = extractionDefaults(await extractorFor(raw).extract(Buffer.from("image")));
    return { ...draft, leftEmpty: warnings.flatMap((warning) => /CAD 10,000 limit, so they were left empty: (.*?)\. /.exec(warning)?.[1] ?? []) };
  };
  const set = (field: any, amount: number) => { field.valueCurrency.amount = amount; };

  const intact = await scan(() => {});
  assert.deepEqual(intact.leftEmpty, []);
  assert.deepEqual([intact.totalCents, intact.receipt.subtotalCents, intact.receipt.taxCents], [2500, 2500, 130]);
  assert.deepEqual(intact.items.map((item) => [item.amountCents, item.discountCents, item.needsCheck]), [[2000, 300, false], [1000, 200, false]]);

  // 25.00 read without its decimal point, and one cent past the limit.
  for (const amount of [129999, 10000.01, -5]) {
    const total = await scan((fields) => set(fields.Total, amount));
    assert.deepEqual(total.leftEmpty, ["the total"]);
    assert.equal(total.totalCents, null);
    assert.deepEqual([total.receipt.subtotalCents, total.receipt.taxCents], [2500, 130]);
    assert.deepEqual(total.items.map((item) => item.finalCents), intact.items.map((item) => item.finalCents));
  }
  assert.equal((await scan((fields) => set(fields.Total, 10000))).totalCents, 1_000_000);

  const tax = await scan((fields) => set(fields.TotalTax, 13000));
  assert.deepEqual(tax.leftEmpty, ["the tax"]);
  assert.deepEqual([tax.summary.taxCents, tax.receipt.taxCents, tax.totalCents], [null, 0, 2500]);

  const subtotal = await scan((fields) => set(fields.Subtotal, 250000));
  assert.deepEqual(subtotal.leftEmpty, ["the subtotal"]);
  assert.deepEqual([subtotal.receipt.subtotalCents, subtotal.totalCents], [null, 2500]);

  const price = await scan((fields) => set(fields.Items.valueArray[0].valueObject.TotalPrice, 200000));
  assert.deepEqual(price.leftEmpty, ["an item price"]);
  assert.deepEqual(price.items.map((item) => [item.amountCents, item.needsCheck]), [[null, true], [1000, false]]);
  assert.deepEqual([price.receipt.subtotalCents, price.totalCents], [2500, 2500]);

  // The readable coupon survives; the misread one is not turned into an item or a discount.
  const coupon = await scan((fields) => set(fields.Items.valueArray[1].valueObject.TotalPrice, -30000));
  assert.deepEqual(coupon.leftEmpty, ["a discount"]);
  assert.deepEqual(coupon.items.map((item) => item.amountCents), [2000, 1000]);
  assert.equal(coupon.receipt.discountCents, 200);

  // These amounts decide how costs are split, so every item stays marked after the message is gone.
  for (const draft of [tax, subtotal, coupon]) assert.ok(draft.items.every((item) => item.needsCheck));
  assert.ok((await scan((fields) => set(fields.Total, 129999))).items.every((item) => !item.needsCheck));

  // One misread tax line leaves the readable one in place, and a negative one is not subtracted.
  for (const amount of [12999, -0.3]) {
    const taxes = await scan((fields) => {
      delete fields.TotalTax;
      fields.TaxDetails = { valueArray: [1.3, amount].map((value) => ({ valueObject: { Amount: { valueCurrency: { amount: value, currencyCode: "CAD" } } } })) };
    });
    assert.deepEqual(taxes.leftEmpty, ["part of the tax"]);
    assert.equal(taxes.receipt.taxCents, 130);
    assert.ok(taxes.items.every((item) => item.needsCheck));
  }

  const several = await scan((fields) => { set(fields.Total, 250000); set(fields.Subtotal, 250000); });
  assert.deepEqual(several.leftEmpty, ["the subtotal, the total"]);
});
test("Azure rejects foreign polling URLs without forwarding credentials and returns recoverable errors", async () => {
  let calls = 0;
  const request: typeof fetch = async () => {
    calls++;
    return new Response(null, {
      status: 202,
      headers: { "operation-location": "https://other.example.test/results/1" },
    });
  };
  await assert.rejects(
    createAzureExtractor(env, request, async () => {})(Buffer.from("image")),
    /Your draft is safe/,
  );
  assert.equal(calls, 1);
  await assert.rejects(
    createAzureExtractor({}, request)(Buffer.from("image")),
    /not configured/,
  );
});
