import { randomUUID } from "node:crypto";
import { z } from "zod";
import { priceDraft } from "../pricing/receipt-pricing.js";
import { boundedArray, itemEvidence, receiptEvidenceFields, type DraftItemInput } from "../receipt-input.js";
import { needsCheckForScan } from "../receipt-needs-check.js";
export const MAX_RECEIPT_AMOUNT = 10000;
const money = z.number().min(0).max(MAX_RECEIPT_AMOUNT);
export const extractedReceipt = z.object({
  merchant: z.string().nullable(),
  text: z.string().max(100000).optional(),
  currency: z.string().nullable(),
  total: money.nullable(),
  items: boundedArray(z
    .array(
      z.object({
        description: z.string(),
        evidence: itemEvidence.optional(),
        plainEnglish: z.string().nullable(),
        quantity: z.string().nullable(),
        amount: money.nullable(),
        discount: money.nullable(),
        discountSource: z.literal("receipt").optional(),
        tax: money.nullable(),
        taxable: z.boolean().nullable(),
      }),
    ), 200),
  subtotal: money.nullable().optional(),
  evidence: receiptEvidenceFields.optional(),
  rawAnalysis: z.record(z.string(), z.unknown()).optional(),
  // Per-scan durations only; the lifecycle logs these without receipt contents.
  scanTimings: z.object({
    azureSubmitMs: z.number().nonnegative(),
    azurePollMs: z.number().nonnegative(),
    mappingMs: z.number().nonnegative(),
  }).optional(),
  pricesIncludeTax: z.boolean().default(false),
  discountTotal: money.nullable(),
  discountFallback: z.boolean().optional(),
  taxTotal: money.nullable(),
  otherCharges: z.number().min(-MAX_RECEIPT_AMOUNT).max(MAX_RECEIPT_AMOUNT).nullable(),
  /** A receipt-wide amount was left empty, so each item's part of it needs checking. */
  splitUncertain: z.boolean().optional(),
  warnings: z.array(z.string()),
});
export type ExtractedReceipt = z.infer<typeof extractedReceipt>;
export type ReceiptExtractor = (image: Buffer) => Promise<ExtractedReceipt>;
const cents = (n: number | null) => Math.round((n ?? 0) * 100);
// Azure alone owns all amounts and the provisional draft. The language model
// runs separately after this result has been persisted.
export function extractionDefaults(data: ExtractedReceipt) {
  data = extractedReceipt.parse(data);
  const warnings = [...data.warnings];
  if (data.currency && data.currency !== "CAD")
    warnings.push(
      `The receipt says ${data.currency}. Only CAD is supported; no currency conversion was applied.`,
    );
  const items: DraftItemInput[] = data.items.map((i) => ({
    id: randomUUID(),
    needsCheck: data.splitUncertain || needsCheckForScan({ amountCents: i.amount === null ? null : cents(i.amount), evidence: i.evidence }),
    manualFinal: false,
    taxable: i.taxable,
    originalText: i.description.slice(0, 1000),
    ...(i.evidence ? { evidence: i.evidence } : {}),
    name:
      i.plainEnglish?.trim().slice(0, 160) ||
      i.description.trim().slice(0, 160) ||
      "Unclear Item",
    quantity: (i.quantity || "1").slice(0, 40),
    amountCents: i.amount === null ? null : cents(i.amount),
    discountCents: cents(i.discount),
    ...(i.discountSource ? { discountSource: i.discountSource } : {}),
    finalCents: 0,
  }));
  const receipt = {
    subtotalCents: data.subtotal == null ? null : cents(data.subtotal),
    // Tax is allocated only from the receipt summary, never added per item.
    taxCents: cents(data.taxTotal),
    discountCents: Math.max(
      0,
      cents(data.discountTotal) -
        items.reduce((sum, i) => sum + i.discountCents, 0),
    ),
    extraCents: cents(data.otherCharges),
    pricesIncludeTax: data.pricesIncludeTax,
    ...(data.discountFallback !== undefined ? { discountFallback: data.discountFallback } : {}),
    ...(data.evidence ? { evidence: data.evidence } : {}),
  };
  const priced = priceDraft({
    receipt,
    items,
    mode: "items",
    title: "",
    notes: "",
    purchaseDate: "",
    timeZone: "",
    totalCents: null,
    participantIds: [],
  });
  return {
    receipt,
    summary: {
      subtotalCents: receipt.subtotalCents,
      taxCents: data.taxTotal === null ? null : cents(data.taxTotal),
      pricesIncludeTax: data.pricesIncludeTax,
    },
    items: priced.items,
    title: data.merchant?.slice(0, 120) || "",
    totalCents: data.total === null ? null : cents(data.total),
    warnings: [
      ...warnings,
      ...priced.warnings,
      ...(!items.length ? ["No items found. Add the items manually."] : []),
    ],
  };
}
