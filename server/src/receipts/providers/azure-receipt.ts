// Azure's documented receipt fields only; no LLM or fixture-dependent corrections.
// https://learn.microsoft.com/azure/ai-services/document-intelligence/prebuilt/receipt
import { BillError } from "../../shared/bill-error.js";
import { attachReceiptDiscounts } from "../processing/receipt-discounts.js";
import { extractedReceipt, MAX_RECEIPT_AMOUNT, type ReceiptExtractor, } from "../processing/receipt-extraction.js";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
type Field = {
  type?: string;
  content?: string;
  valueString?: string;
  valueNumber?: number;
  valueCurrency?: { amount?: number; currencyCode?: string };
  valueArray?: Field[];
  valueObject?: Record<string, Field>;
  confidence?: number;
  valueCountryRegion?: string;
  boundingRegions?: { pageNumber: number; polygon: number[] }[];
};
export type AnalyzeResult = {
  modelId?: string;
  apiVersion?: string;
  content?: string;
  documents?: { fields?: Record<string, Field>; confidence?: number }[];
  pages?: { pageNumber?: number; width?: number; height?: number; unit?: string }[];
};
function amount(field?: Field) {
  const n = field?.valueCurrency?.amount ?? field?.valueNumber;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}
function string(field?: Field) {
  return field?.valueString ?? field?.content ?? null;
}
function lineAmount(row: Field) {
  const total = amount(row.valueObject?.TotalPrice);
  const price = amount(row.valueObject?.Price);
  return total ?? (price !== null && price < 0 ? price : null);
}

/** Transient row selection shared with benchmark provenance; never serialized in draft/evidence. */
export function azureItemRowIndices(result: AnalyzeResult): number[] {
  return (result.documents?.[0]?.fields?.Items?.valueArray ?? [])
    .flatMap((row, index) => (lineAmount(row) ?? 0) >= 0 ? [index] : []);
}

export function normalizeAzure(result: AnalyzeResult) {
  const documents = result.documents ?? [];
  if (documents.length !== 1)
    throw new Error(
      `Expected one receipt, Azure returned ${documents.length} documents. Inspect the raw response.`,
    );
  const f = documents[0]!.fields ?? {};
  const rows = f.Items?.valueArray ?? [];
  const itemRows = azureItemRowIndices(result).map((index) => rows[index]!);
  // Discounts attach as if Azure had not returned an amount beyond the limit.
  const cents = (value: number | null) =>
    value === null || Math.abs(value) > MAX_RECEIPT_AMOUNT ? null : Math.round(value * 100);
  const discountResult = attachReceiptDiscounts(
    itemRows.map((row) => ({
      amountCents: cents(amount(row.valueObject?.TotalPrice)),
      productCode: string(row.valueObject?.ProductCode) ?? undefined,
      content: row.content ?? "",
    })),
    rows.map((row) => {
      const value = lineAmount(row);
      return {
        amountCents: cents(value),
        content: row.content ?? "",
        ...(value === null || value >= 0 ? { itemIndex: itemRows.indexOf(row) } : {}),
      };
    }),
    cents(amount(f.Subtotal)),
  );
  const currencies = new Set<string>();
  function collect(field: Field) {
    if (field.valueCurrency?.currencyCode)
      currencies.add(field.valueCurrency.currencyCode);
    field.valueArray?.forEach(collect);
    Object.values(field.valueObject ?? {}).forEach(collect);
  }
  Object.values(f).forEach(collect);
  const totalTax = amount(f.TotalTax);
  const taxes =
    totalTax !== null
      ? [{ label: "TotalTax", amount: totalTax }]
      : (f.TaxDetails?.valueArray ?? []).flatMap((t) => {
          const fields = t.valueObject ?? {};
          const n = amount(fields.Amount);
          return n === null
            ? []
            : [{ label: string(fields.Description) || "Tax", amount: n }];
        });
  const taxDetails = f.TaxDetails?.valueArray?.map((entry) => {
    const detail = entry.valueObject ?? {};
    return {
      ...(amount(detail.Amount) !== null ? { amount: amount(detail.Amount)! } : {}),
      ...(amount(detail.Rate) !== null ? { rate: amount(detail.Rate)! } : {}),
      ...(amount(detail.NetAmount) !== null ? { netAmount: amount(detail.NetAmount)! } : {}),
      ...(string(detail.Description) !== null ? { description: string(detail.Description)! } : {}),
    };
  });
  return {
    evidence: {
      pages: (result.pages ?? []).flatMap(({ pageNumber, width, height, unit }) =>
        Number.isInteger(pageNumber) && typeof width === "number" && width > 0 &&
        typeof height === "number" && height > 0 && typeof unit === "string"
          ? [{ pageNumber: pageNumber!, width, height, unit }]
          : []),
      ...(f.CountryRegion?.valueCountryRegion ? { countryRegion: f.CountryRegion.valueCountryRegion } : {}),
      ...(taxDetails ? { taxDetails } : {}),
    },
    merchant: string(f.MerchantName),
    currency: currencies.size === 1 ? [...currencies][0] : null,
    items: itemRows.map((row, index) => {
      const item = row.valueObject ?? {};
      return {
        discountCents: discountResult.itemDiscountsCents[index]!,
        description: row.content || string(item.Description) || "Unclear Item",
        evidence: {
          ...(item.Description?.confidence !== undefined ? { descriptionConfidence: item.Description.confidence } : {}),
          ...(item.TotalPrice?.confidence !== undefined ? { priceConfidence: item.TotalPrice.confidence } : {}),
          ...(item.Price?.confidence !== undefined ? { unitPriceConfidence: item.Price.confidence } : {}),
          ...(item.Description?.boundingRegions ? { descriptionRegions: item.Description.boundingRegions } : {}),
          ...(item.TotalPrice?.boundingRegions ? { priceRegions: item.TotalPrice.boundingRegions } : {}),
          ...(item.Price?.boundingRegions ? { unitPriceRegions: item.Price.boundingRegions } : {}),
          ...(row.boundingRegions ? { regions: row.boundingRegions } : {}),
          ...(string(item.ProductCode) !== null ? { productCode: string(item.ProductCode)! } : {}),
          ...(string(item.QuantityUnit) !== null ? { quantityUnit: string(item.QuantityUnit)! } : {}),
          ...(amount(item.Price) !== null ? { unitPrice: amount(item.Price)! } : {}),
          ...(row.content !== undefined ? { content: row.content } : {}),
        },
        quantity: amount(item.Quantity),
        unitPrice: amount(item.Price),
        totalPrice: amount(item.TotalPrice),
      };
    }),
    subtotal: amount(f.Subtotal),
    total: amount(f.Total),
    taxes,
    discountTotal: discountResult.receiptDiscountCents,
    discountFallback: discountResult.fallback,
    discountOverLimit: rows.some((row) => (lineAmount(row) ?? 0) < -MAX_RECEIPT_AMOUNT),
    roundingAdjustment: null,
    warnings: [
      ...(discountResult.fallback ? ["Discount attachment did not reconcile to the printed subtotal. Review item discounts and the remaining gap; it was not absorbed as a discount."] : []),
      "Review discounts and other adjustments. Azure does not provide standard receipt fields for them.",
      ...(currencies.size > 1
        ? ["Azure returned multiple currency codes; currency is left unknown."]
        : []),
      ...(rows.some((row) => amount(row.valueObject?.TotalPrice) === null)
        ? ["Some item amounts were not returned by Azure."]
        : []),
    ],
  };
}
async function azureReceipt(
  bytes: Buffer,
  request: typeof fetch,
  wait: (ms: number, signal: AbortSignal) => Promise<unknown>,
  env: NodeJS.ProcessEnv,
) {
  const endpoint = env.AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT;
  const key = env.AZURE_DOCUMENT_INTELLIGENCE_KEY;
  if (!endpoint || !key)
    throw new Error(
      "Configure AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT and AZURE_DOCUMENT_INTELLIGENCE_KEY.",
    );
  const base = new URL(endpoint);
  if (
    base.protocol !== "https:" ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new Error("Azure endpoint must use HTTPS.");
  const headers = { "Ocp-Apim-Subscription-Key": key };
  const signal = AbortSignal.timeout(120000);
  const submitStart = performance.now();
  const response = await request(
    new URL(
      "/documentintelligence/documentModels/prebuilt-receipt:analyze?api-version=2024-11-30",
      base,
    ),
    {
      method: "POST",
      headers: { ...headers, "Content-Type": "image/jpeg" },
      body: new Uint8Array(bytes),
      signal,
      redirect: "error",
    },
  );
  const submitEnd = performance.now();
  if (!response.ok)
    throw new Error(
      `Azure analyze HTTP ${response.status}: ${(await response.text()).slice(0, 400)}`,
    );
  const location = response.headers.get("operation-location");
  if (!location) throw new Error("Azure did not return an operation URL.");
  const operation = new URL(location);
  if (
    operation.origin !== base.origin ||
    operation.username ||
    operation.password
  )
    throw new Error("Azure returned an unexpected operation host.");
  let pause = Number(response.headers.get("retry-after")) || 2;
  for (;;) {
    await wait(Math.min(Math.max(pause, 1), 10) * 1000, signal);
    signal.throwIfAborted();
    const poll = await request(operation, {
      headers,
      signal,
      redirect: "error",
    });
    if (!poll.ok)
      throw new Error(
        `Azure result HTTP ${poll.status}: ${(await poll.text()).slice(0, 400)}`,
      );
    const body = (await poll.json()) as {
      status: string;
      analyzeResult?: AnalyzeResult;
      error?: { code?: string; message?: string };
    };
    if (body.status === "succeeded" && body.analyzeResult)
      return {
        analyzeResult: body.analyzeResult,
        azureSubmitMs: submitEnd - submitStart,
        azurePollMs: performance.now() - submitEnd,
      };
    if (body.status === "failed" || body.status === "canceled")
      throw new Error(
        `Azure ${body.status}: ${body.error?.code ?? ""} ${body.error?.message ?? ""}`,
      );
    pause = Number(poll.headers.get("retry-after")) || 2;
  }
}

/** Pure production mapping, shared by the extractor and offline benchmark. */
export function mapAzureAnalysis(result: AnalyzeResult) {
  const data = normalizeAzure(result);
  const content = result.content;
  // An amount outside the accepted range is most likely a misread. Leave it empty
  // and name it for checking, so it cannot fail the whole scan.
  const leftEmpty = new Set<string>(data.discountOverLimit ? ["a discount"] : []);
  const usable = (value: number) => value >= 0 && value <= MAX_RECEIPT_AMOUNT;
  const accepted = (value: number | null, name: string) => {
    if (value === null || usable(value)) return value;
    leftEmpty.add(name);
    return null;
  };
  const items = data.items.map((item) => ({ ...item, totalPrice: accepted(item.totalPrice, "an item price") }));
  const subtotal = accepted(data.subtotal, "the subtotal");
  const taxName = data.taxes.some((tax) => usable(tax.amount)) ? "part of the tax" : "the tax";
  const taxes = data.taxes.map((tax) => accepted(tax.amount, taxName)).filter((value) => value !== null);
  const taxTotal = accepted(taxes.length ? taxes.reduce((sum, tax) => sum + tax, 0) : null, "the tax");
  // extractionDefaults subtracts own discounts from this overall total.
  const discountTotal = accepted(
    (data.discountTotal + data.items.reduce((sum, item) => sum + item.discountCents, 0)) / 100, "a discount");
  // These decide how costs are split between items, unlike a total, which stays visibly missing.
  const splitUncertain = ["the subtotal", "the tax", "part of the tax", "a discount"].some((name) => leftEmpty.has(name));
  const total = accepted(data.total, "the total");
  return extractedReceipt.parse({
    merchant: data.merchant,
    evidence: data.evidence,
    rawAnalysis: result as Record<string, unknown>,
    text: content?.slice(0, 100000),
    currency: data.currency,
    total,
    subtotal,
    pricesIncludeTax:
      /(?:prices?\s+(?:include|inclusive\s+of)\s+(?:tax|gst|hst|vat)|(?:tax|gst|hst|vat)\s+included)/i.test(
        content ?? "",
      ),
    items: items.map((item) => ({
      description: item.description,
      evidence: item.evidence,
      plainEnglish: null,
      quantity: item.quantity === null ? null : String(item.quantity),
      amount: item.totalPrice,
      discount: item.discountCents / 100,
      ...(item.discountCents ? { discountSource: "receipt" as const } : {}),
      tax: null,
      taxable: null,
    })),
    taxTotal,
    discountTotal,
    discountFallback: data.discountFallback,
    otherCharges: null,
    splitUncertain,
    warnings: [
      ...(leftEmpty.size
        ? [`Some amounts were unreadable or above the CAD 10,000 limit, so they were left empty: ${[...leftEmpty].join(", ")}. Check the receipt and enter them.`]
        : []),
      ...data.warnings,
    ],
  });
}

export function createAzureExtractor(
  env: NodeJS.ProcessEnv = process.env,
  request: typeof fetch = fetch,
  wait: (ms: number, signal: AbortSignal) => Promise<unknown> = (ms, signal) =>
    delay(ms, undefined, { signal }),
): ReceiptExtractor {
  return async (image) => {
    if (
      !env.AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT ||
      !env.AZURE_DOCUMENT_INTELLIGENCE_KEY
    )
      throw new BillError(
        503,
        "Receipt scanning is not configured. You can enter items manually.",
      );
    try {
      const { analyzeResult, azureSubmitMs, azurePollMs } = await azureReceipt(image, request, wait, env);
      const mappingStart = performance.now();
      const mapped = mapAzureAnalysis(analyzeResult);
      return {
        ...mapped,
        scanTimings: {
          azureSubmitMs,
          azurePollMs,
          mappingMs: performance.now() - mappingStart,
        },
      };
    } catch {
      throw new BillError(
        502,
        "Could not read this receipt. Your draft is safe. Retry, replace the photo, or enter items manually.",
      );
    }
  };
}
export const azureExtract = createAzureExtractor();
