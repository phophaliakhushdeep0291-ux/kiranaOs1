import crypto from "crypto";
import db from "../../db.js";
import { serializableTransaction } from "../../lib/transactions.js";
import { env } from "../../config/env.js";
import { AppError } from "../../middleware/error.js";
import { getDateRange } from "../../utils/dates.js";
import { gspHttpReadiness, submitEInvoiceToGsp, submitEWayBillToGsp } from "./gsp-http.provider.js";
import { createAuditLog } from "../audit/audit.service.js";
import { allocateInvoiceDiscount, GST_EXPORT_STATE_CODE, validateGstin, validateHsn } from "../../utils/gst.js";
import { billSellerIdentity } from "../../utils/gstIdentity.js";

export { validateGstin, validateHsn } from "../../utils/gst.js";

async function writeRequiredComplianceAudit(client, entry) {
  const audit = await createAuditLog({ ...entry, client });
  if (!audit) {
    throw new AppError("Compliance change could not be audited", 503, "AUDIT_WRITE_FAILED");
  }
  return audit;
}

/**
 * One category, however it was spelled when it was saved. "Main Course" from a
 * starter item and "main_course" from the product form are the same shelf, and a
 * shop that set the tax on one would not know the other half was left behind.
 */
function categoryIdentity(category) {
  return String(category ?? "").toLowerCase().replace(/[\s_-]+/g, "");
}

export async function getHsnCategorySummary(shopId) {
  const products = await db.product.findMany({
    where: { shopId, deletedAt: null },
    select: { category: true, hsn: true, gstRate: true },
    orderBy: { category: "asc" },
  });
  const groups = new Map();
  for (const product of products) {
    const key = categoryIdentity(product.category) || "__uncategorised__";
    const group = groups.get(key) ?? { category: product.category?.trim() || null, productCount: 0, hsnCodes: new Set(), gstRates: new Set(), missingHsn: 0, invalidHsn: 0 };
    group.productCount += 1;
    if (!product.hsn) group.missingHsn += 1;
    else if (!validateHsn(product.hsn).valid) group.invalidHsn += 1;
    else group.hsnCodes.add(product.hsn);
    group.gstRates.add(Number(product.gstRate ?? 0));
    groups.set(key, group);
  }
  return {
    categories: [...groups.values()].map((group) => ({
      category: group.category,
      label: group.category || "Uncategorised",
      productCount: group.productCount,
      hsn: group.hsnCodes.size === 1 ? [...group.hsnCodes][0] : null,
      gstRate: group.gstRates.size === 1 ? [...group.gstRates][0] : null,
      missingHsn: group.missingHsn,
      invalidHsn: group.invalidHsn,
      consistent: group.hsnCodes.size <= 1 && group.gstRates.size <= 1 && group.missingHsn === 0 && group.invalidHsn === 0,
    })),
  };
}

export async function assignHsnToCategory(shopId, input, actor = {}, req = null) {
  if (!validateHsn(input.hsn).valid) throw new AppError("HSN must contain 4, 6 or 8 digits", 400, "INVALID_HSN");
  const gstRate = Number(input.gstRate);
  const result = await serializableTransaction(async (tx) => {
    const saved = await tx.product.groupBy({ by: ["category"], where: { shopId, deletedAt: null } });
    const spellings = saved.map((row) => row.category).filter((category) => categoryIdentity(category) === categoryIdentity(input.category));
    const updated = await tx.product.updateMany({
      where: { shopId, deletedAt: null, category: { in: spellings } },
      data: { hsn: input.hsn, gstRate },
    });
    if (updated.count === 0) throw new AppError("No active products were found in that category", 404, "PRODUCT_CATEGORY_EMPTY");
    await writeRequiredComplianceAudit(tx, {
      shopId,
      userId: actor.userId,
      action: "HSN_CATEGORY_ASSIGNED",
      entityType: "ProductCategory",
      entityId: input.category || "uncategorised",
      metadata: { category: input.category, hsn: input.hsn, gstRate, productCount: updated.count },
      req,
    });
    return updated;
  });
  return { updatedProducts: result.count, category: input.category, hsn: input.hsn, gstRate };
}

export async function getReadiness(shopId) {
  const [shop, locations, taxableProducts, gstInvoiceCount, documentCount, legacyTransferReviewCount, pendingEWayReviewCount] = await Promise.all([
    db.shop.findUnique({ where: { id: shopId }, select: { id: true, name: true, gstNumber: true, city: true, address: true } }),
    db.storeLocation.findMany({ where: { shopId, active: true }, select: { id: true, code: true, name: true, gstNumber: true, gstStateCode: true } }),
    db.product.findMany({ where: { shopId, deletedAt: null, gstRate: { gt: 0 } }, select: { id: true, name: true, hsn: true, gstRate: true } }),
    db.bill.count({ where: { shopId, billType: "gst_invoice", status: "active" } }),
    db.complianceDocument.count({ where: { shopId } }),
    db.stockTransfer.count({ where: { shopId, complianceStatus: "legacy_review_required" } }),
    db.stockTransfer.count({ where: { shopId, eWayReviewRequired: true, eWayReviewStatus: "pending" } }),
  ]);
  if (!shop) throw new AppError("Shop not found", 404, "SHOP_NOT_FOUND");
  const registrationRows = locations.length > 0
    ? locations
    : [{ id: shop.id, code: "SHOP", name: shop.name, gstNumber: shop.gstNumber, gstStateCode: null }];
  const registrations = registrationRows.map((location) => {
    const result = validateGstin(location.gstNumber);
    return {
      locationId: location.id,
      code: location.code,
      name: location.name,
      gstin: result.valid ? result.normalized : location.gstNumber || null,
      stateCode: result.valid ? result.stateCode : location.gstStateCode || null,
      formatValid: result.valid,
      reason: result.valid ? null : result.reason,
      portalVerified: false,
    };
  });
  const invalidRegistrations = registrations.filter((row) => !row.formatValid);
  const uniqueGstins = [...new Set(registrations.filter((row) => row.formatValid).map((row) => row.gstin))];
  const missingHsn = taxableProducts.filter((row) => !row.hsn);
  const invalidHsn = taxableProducts.filter((row) => row.hsn && !validateHsn(row.hsn).valid);
  const liveProvider = env.GST_PROVIDER === "gsp_http" ? gspHttpReadiness() : {
    mode: env.GST_PROVIDER,
    providerName: env.GST_PROVIDER === "sandbox" ? "KiranaOS sandbox" : null,
    configured: env.GST_PROVIDER === "sandbox",
    certified: false,
    legalSubmission: false,
  };
  const checks = [
    { key: "gstin", label: "Valid GSTIN on every active location", ready: invalidRegistrations.length === 0, detail: `${registrations.length - invalidRegistrations.length}/${registrations.length} locations have locally valid format and checksum` },
    { key: "multi_gstin", label: "Registration-scoped GST exports", ready: true, detail: `${uniqueGstins.length} seller registration${uniqueGstins.length === 1 ? "" : "s"}; GSTR working papers are blocked unless exactly one GSTIN is selected` },
    { key: "hsn", label: "HSN coverage on taxable products", ready: missingHsn.length === 0 && invalidHsn.length === 0, detail: `${taxableProducts.length - missingHsn.length - invalidHsn.length}/${taxableProducts.length} taxable products valid` },
    { key: "invoice_register", label: "Auditable GST invoice register", ready: true, detail: `${gstInvoiceCount} GST invoices available with immutable seller snapshots` },
    { key: "transfer_documents", label: "Registered stock-transfer documents", ready: legacyTransferReviewCount === 0, detail: legacyTransferReviewCount === 0 ? "No undocumented legacy transfer records are open" : `${legacyTransferReviewCount} legacy transfer record(s) need document review` },
    { key: "provider", label: "Certified GSTN/GSP submission", ready: liveProvider.legalSubmission, detail: liveProvider.legalSubmission ? `${liveProvider.providerName} is configured for legal IRN submission` : liveProvider.configured ? "A non-legal sandbox is enabled, or provider certification is not attested" : "No certified GSP is connected; filing remains blocked by design" },
    { key: "eway", label: "E-way bill applicability reviews", ready: pendingEWayReviewCount === 0, detail: pendingEWayReviewCount === 0 ? "No threshold-triggered transfer reviews are pending" : `${pendingEWayReviewCount} transfer review(s) need external evidence or a retained not-required reason` },
  ];
  return {
    score: Math.round((checks.filter((row) => row.ready).length / checks.length) * 100),
    legallyReady: checks.every((row) => row.ready),
    provider: liveProvider,
    checks,
    registrations,
    gaps: { invalidRegistrations: invalidRegistrations.slice(0, 25), missingHsn: missingHsn.slice(0, 25), invalidHsn: invalidHsn.slice(0, 25), transferReviewCount: legacyTransferReviewCount + pendingEWayReviewCount, legacyTransferReviewCount, pendingEWayReviewCount },
    stats: { taxableProducts: taxableProducts.length, gstInvoices: gstInvoiceCount, complianceDocuments: documentCount, activeLocations: registrations.length, sellerRegistrations: uniqueGstins.length, pendingEWayReviews: pendingEWayReviewCount },
  };
}

function taxableForLine(line, gstMode) {
  const total = Math.abs(Number(line.lineTotal) || 0);
  const rate = Number(line.gstRate) || 0;
  if (gstMode === "none" || rate <= 0) return total;
  return gstMode === "exclusive" ? total : total / (1 + rate / 100);
}

export function calculateLineTaxBreakdown(line, gstMode, sellerStateCode = "", buyerStateCode = "") {
  const sign = Number(line.lineTotal) < 0 ? -1 : 1;
  const taxableMagnitude = taxableForLine(line, gstMode);
  const rate = Number(line.gstRate) || 0;
  const taxMagnitude = gstMode === "exclusive"
    ? taxableMagnitude * rate / 100
    : Math.max(0, Math.abs(Number(line.lineTotal)) - taxableMagnitude);
  const taxableValue = taxableMagnitude * sign;
  const tax = taxMagnitude * sign;
  const normalizedBuyerState = String(buyerStateCode || "").padStart(2, "0");
  const placeOfSupply = normalizedBuyerState !== "00" ? normalizedBuyerState : sellerStateCode;
  const interstate = Boolean(placeOfSupply && sellerStateCode && placeOfSupply !== sellerStateCode);
  return {
    taxableValue: Number(taxableValue.toFixed(2)),
    tax: Number(tax.toFixed(2)),
    placeOfSupply,
    supplyType: interstate ? "interstate" : "intrastate",
    cgst: interstate ? 0 : Number((tax / 2).toFixed(2)),
    sgst: interstate ? 0 : Number((tax - Number((tax / 2).toFixed(2))).toFixed(2)),
    igst: interstate ? Number(tax.toFixed(2)) : 0,
    lineTotal: Number((taxableValue + tax).toFixed(2)),
  };
}

/** Allocate an invoice-recorded discount before calculating every GST rate bucket. */
export function buildInvoiceTaxSnapshot(bill, sellerStateCode = "") {
  const enteredValues = bill.items.map((item) => Math.abs(Number(item.lineTotal) || 0));
  const allocation = allocateInvoiceDiscount(enteredValues, Math.abs(Number(bill.discount ?? 0)));
  const lines = bill.items.map((item, index) => {
    const sign = Number(item.lineTotal) < 0 ? -1 : 1;
    const discountedLineTotal = (allocation.discountedLineTotals[index] ?? 0) * sign;
    const tax = calculateLineTaxBreakdown(
      { ...item, lineTotal: discountedLineTotal },
      bill.gstMode,
      sellerStateCode,
      bill.buyerStateCode,
    );
    const allocatedDiscount = (allocation.allocations[index] ?? 0) * sign;
    return {
      item,
      tax,
      grossLineTotal: Number((tax.lineTotal + allocatedDiscount).toFixed(2)),
      discount: Number(allocatedDiscount.toFixed(2)),
      netLineTotal: tax.lineTotal,
    };
  });
  const netInvoiceValue = Number(lines.reduce((sum, row) => sum + row.netLineTotal, 0).toFixed(2));
  const discount = Number(lines.reduce((sum, row) => sum + row.discount, 0).toFixed(2));
  const calculatedTax = Number(lines.reduce((sum, row) => sum + row.tax.tax, 0).toFixed(2));
  const recordedTax = Number(Number(bill.gst ?? calculatedTax).toFixed(2));
  return {
    lines,
    taxableValue: Number(lines.reduce((sum, row) => sum + row.tax.taxableValue, 0).toFixed(2)),
    tax: calculatedTax,
    recordedTax,
    taxDifference: Number((recordedTax - calculatedTax).toFixed(2)),
    discount,
    grossInvoiceValue: Number((netInvoiceValue + discount).toFixed(2)),
    netInvoiceValue,
  };
}

/** An export invoice names GST's foreign-country code as its place of supply. */
function isExportPlaceOfSupply(code) {
  return String(code ?? "").trim().padStart(2, "0") === GST_EXPORT_STATE_CODE;
}

/**
 * Zero-rated either way: WPAY when IGST was charged on the export (and is claimed
 * back as a refund), WOPAY when it left under an LUT or bond without IGST.
 */
function exportTypeFor(snapshot) {
  return snapshot.lines.some((line) => line.tax.igst !== 0) ? "WPAY" : "WOPAY";
}

export async function getGstInvoiceRegister(shopId, query = {}) {
  const { start, end } = getDateRange(query.range === "custom" ? null : query.range, query.from, query.to, env.DAILY_CLOSING_TIMEZONE);
  const sellerFilter = query.sellerGstin ? { sellerGstin: query.sellerGstin } : {};
  const [shop, bills] = await Promise.all([
    db.shop.findUnique({ where: { id: shopId }, select: { name: true, gstNumber: true, address: true, city: true } }),
    db.bill.findMany({
      where: { shopId, ...sellerFilter, ...(query.locationId && { locationId: query.locationId }), status: "active", billType: { not: "estimate" }, businessDate: { gte: start, lte: end } },
      orderBy: { businessDate: "asc" },
      include: { items: { include: { product: { select: { hsn: true } } } }, payments: true },
    }),
  ]);
  if (!shop) throw new AppError("Shop not found", 404, "SHOP_NOT_FOUND");
  const originalIds = [...new Set(bills.map((bill) => bill.returnOfBillId).filter(Boolean))];
  const originalBills = originalIds.length > 0
    ? await db.bill.findMany({ where: { shopId, id: { in: originalIds } }, select: { id: true, billNo: true, businessDate: true, buyerGstin: true, buyerStateCode: true, buyerAddress: true, customerName: true, grandTotal: true, sellerGstin: true, sellerStateCode: true, sellerLegalName: true, sellerTradeName: true, sellerAddress: true, sellerCity: true } })
    : [];
  const originalById = new Map(originalBills.map((bill) => [bill.id, bill]));
  // Table 6A reports each export with the port and shipping bill it left India
  // under. Those facts are recorded on the trade order and its dispatch, not on
  // the bill, so fetch them only when the period holds an export.
  const exportBillIds = bills.filter((bill) => bill.billType !== "sales_return" && isExportPlaceOfSupply(bill.buyerStateCode)).map((bill) => bill.id);
  const exportShipments = exportBillIds.length > 0
    ? await db.tradeDispatch.findMany({ where: { shopId, billId: { in: exportBillIds } }, select: { billId: true, shippingBillNumber: true, shippingBillDate: true, order: { select: { portOfLoading: true } } } })
    : [];
  const shipmentByBillId = new Map(exportShipments.map((row) => [row.billId, row]));
  const rows = [];
  for (const bill of bills) {
    const original = bill.returnOfBillId ? originalById.get(bill.returnOfBillId) : null;
    const effectiveBill = original ? {
      ...bill,
      buyerGstin: bill.buyerGstin || original.buyerGstin,
      buyerStateCode: bill.buyerStateCode || original.buyerStateCode,
      buyerAddress: bill.buyerAddress || original.buyerAddress,
      customerName: bill.customerName || original.customerName,
      sellerGstin: bill.sellerGstin ?? original.sellerGstin,
      sellerStateCode: bill.sellerStateCode ?? original.sellerStateCode,
      sellerLegalName: bill.sellerLegalName ?? original.sellerLegalName,
      sellerTradeName: bill.sellerTradeName ?? original.sellerTradeName,
      sellerAddress: bill.sellerAddress ?? original.sellerAddress,
      sellerCity: bill.sellerCity ?? original.sellerCity,
    } : bill;
    const seller = billSellerIdentity(effectiveBill, shop);
    const snapshot = buildInvoiceTaxSnapshot(effectiveBill, seller.sellerStateCode || "");
    const exportType = isExportPlaceOfSupply(effectiveBill.buyerStateCode) ? exportTypeFor(snapshot) : "";
    const shipment = exportType ? shipmentByBillId.get(bill.id) : null;
    for (const { item, tax, discount, grossLineTotal, netLineTotal } of snapshot.lines) {
      rows.push({
        invoiceNumber: bill.billNo,
        invoiceDate: bill.businessDate.toISOString().slice(0, 10),
        invoiceType: bill.billType,
        documentType: bill.billType === "sales_return" ? "credit_note" : "invoice",
        originalInvoiceNumber: original?.billNo || "",
        originalInvoiceDate: original?.businessDate?.toISOString().slice(0, 10) || "",
        originalInvoiceValue: Number(original?.grandTotal ?? 0),
        locationId: bill.locationId || null,
        sellerGstin: seller.sellerGstin || "",
        sellerStateCode: seller.sellerStateCode || "",
        sellerLegalName: seller.sellerLegalName || "",
        sellerTradeName: seller.sellerTradeName || "",
        customerName: effectiveBill.customerName,
        buyerGstin: effectiveBill.buyerGstin || "",
        buyerStateCode: effectiveBill.buyerStateCode || "",
        placeOfSupply: tax.placeOfSupply,
        supplyType: tax.supplyType,
        hsn: item.hsn || item.product?.hsn || "",
        description: item.name,
        quantity: item.quantity,
        unit: item.enteredUnit,
        gstRate: item.gstRate,
        taxableValue: tax.taxableValue,
        cgst: tax.cgst,
        sgst: tax.sgst,
        igst: tax.igst,
        grossLineTotal,
        discount,
        lineTotal: netLineTotal,
        paymentModes: [...new Set(bill.payments.map((payment) => payment.mode))].join("+"),
        exportType,
        portCode: shipment?.order?.portOfLoading || "",
        shippingBillNumber: shipment?.shippingBillNumber || "",
        shippingBillDate: shipment?.shippingBillDate ? shipment.shippingBillDate.toISOString().slice(0, 10) : "",
      });
    }
  }
  // Table 13 needs every document number issued in the selected registration scope,
  // including cancelled documents that never reach the active rows above.
  const issued = await db.bill.findMany({
    where: { shopId, ...sellerFilter, ...(query.locationId && { locationId: query.locationId }), billType: { not: "estimate" }, businessDate: { gte: start, lte: end } },
    select: { billNo: true, status: true, sellerGstin: true },
    orderBy: { billNo: "asc" },
  });
  const documents = issued.map((bill) => ({ invoiceNumber: bill.billNo, sellerGstin: bill.sellerGstin || "", cancelled: bill.status === "cancelled" }));
  const registrationMap = new Map();
  for (const row of rows) {
    const entry = registrationMap.get(row.sellerGstin) ?? { sellerGstin: row.sellerGstin, sellerLegalName: row.sellerLegalName, invoiceNumbers: new Set(), rowCount: 0 };
    entry.invoiceNumbers.add(row.invoiceNumber);
    entry.rowCount += 1;
    registrationMap.set(row.sellerGstin, entry);
  }
  const registrations = [...registrationMap.values()].map(({ invoiceNumbers, ...entry }) => ({ ...entry, invoiceCount: invoiceNumbers.size }));
  const filingScopeRequired = !query.sellerGstin && registrations.filter((row) => row.sellerGstin).length > 1;

  return {
    from: start.toISOString(),
    to: end.toISOString(),
    invoiceCount: bills.length,
    rowCount: rows.length,
    rows,
    documents,
    registrationScope: {
      selectedGstin: query.sellerGstin || null,
      registrations,
      filingScopeRequired,
      warning: filingScopeRequired ? "Select one seller GSTIN before generating GSTR working papers; GST returns are registration-specific." : null,
    },
  };
}

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function registerToCsv(register) {
  const keys = ["invoiceNumber", "invoiceDate", "invoiceType", "documentType", "originalInvoiceNumber", "originalInvoiceDate", "sellerGstin", "sellerLegalName", "sellerTradeName", "customerName", "buyerGstin", "sellerStateCode", "placeOfSupply", "supplyType", "hsn", "description", "quantity", "unit", "gstRate", "taxableValue", "cgst", "sgst", "igst", "grossLineTotal", "discount", "lineTotal", "paymentModes"];
  const labels = ["Document Number", "Document Date", "Bill Type", "Document Type", "Original Invoice Number", "Original Invoice Date", "Seller GSTIN", "Seller Legal Name", "Seller Trade Name", "Customer", "Buyer GSTIN", "Seller State", "Place of Supply", "Supply Type", "HSN", "Description", "Quantity", "Unit", "GST Rate", "Taxable Value", "CGST", "SGST", "IGST", "Gross Line Total", "Invoice Discount", "Net Line Total", "Payment Modes"];
  return [labels.join(","), ...register.rows.map((row) => keys.map((key) => csvCell(row[key])).join(","))].join("\r\n");
}

/**
 * GSTR-1 Table 12 reports quantities in GSTN's Unit Quantity Codes, not in the
 * free text a counter types. Anything unmapped falls back to OTH ("others"),
 * which the portal accepts, rather than failing the export.
 */
const UQC_BY_UNIT = {
  kg: "KGS", kgs: "KGS", kilogram: "KGS", kilograms: "KGS",
  g: "GMS", gm: "GMS", gms: "GMS", gram: "GMS", grams: "GMS",
  l: "LTR", ltr: "LTR", litre: "LTR", liter: "LTR", litres: "LTR",
  ml: "MLT", mls: "MLT",
  piece: "NOS", pieces: "NOS", pc: "NOS", pcs: "NOS", nos: "NOS", no: "NOS", unit: "NOS", units: "NOS",
  packet: "PAC", packets: "PAC", pack: "PAC", pkt: "PAC", pouch: "PAC",
  box: "BOX", boxes: "BOX", carton: "BOX",
  bag: "BAG", bags: "BAG", sack: "BAG",
  bottle: "BTL", bottles: "BTL", btl: "BTL",
  tin: "TIN", can: "CAN", jar: "JAR", tube: "TUB",
  dozen: "DOZ", doz: "DOZ",
  pair: "PRS", pairs: "PRS",
  bundle: "BDL", roll: "ROL", set: "SET", sheet: "SHT", square_feet: "SQF", metre: "MTR", meter: "MTR",
  quintal: "QTL", tonne: "TON", ton: "TON",
};

export function toUqc(unit) {
  const key = String(unit ?? "").trim().toLowerCase().replace(/\s+/g, "_");
  return UQC_BY_UNIT[key] ?? "OTH";
}

/** Inter-state B2C invoices above this value are reported invoice-wise (B2CL), not summarised. */
const B2CL_INVOICE_VALUE_THRESHOLD = 250000;

const money = (value) => Number((Number(value) || 0).toFixed(2));

function groupRegisterByDocument(register) {
  const documents = new Map();
  for (const row of register.rows) {
    const existing = documents.get(row.invoiceNumber);
    if (existing) {
      existing.rows.push(row);
      existing.invoiceValue = money(existing.invoiceValue + Number(row.lineTotal));
      continue;
    }
    documents.set(row.invoiceNumber, {
      invoiceNumber: row.invoiceNumber,
      invoiceDate: row.invoiceDate,
      documentType: row.documentType,
      buyerGstin: row.buyerGstin,
      customerName: row.customerName,
      placeOfSupply: row.placeOfSupply,
      supplyType: row.supplyType,
      exportType: row.exportType,
      originalInvoiceNumber: row.originalInvoiceNumber,
      originalInvoiceDate: row.originalInvoiceDate,
      originalInvoiceValue: row.originalInvoiceValue,
      invoiceValue: money(row.lineTotal),
      rows: [row],
    });
  }
  return [...documents.values()];
}

/**
 * Table 8 — nil rated, exempted and non-GST outward supplies, split the four
 * ways the return asks for. A kirana sells a large share of 0% goods (atta,
 * milk, salt, fresh produce), so leaving these inside B2CS overstates taxable
 * turnover. Distinguishing "nil rated" from "exempt" from "non-GST" needs a
 * per-item legal classification the catalogue does not carry, so they are
 * reported together and the filing warning says so.
 */
function nilRatedBucketKey(row) {
  const interstate = row.supplyType === "interstate";
  const registered = Boolean(row.buyerGstin);
  if (interstate && registered) return "interstate_registered";
  if (!interstate && registered) return "intrastate_registered";
  if (interstate) return "interstate_unregistered";
  return "intrastate_unregistered";
}

const NIL_BUCKET_LABELS = {
  interstate_registered: "Inter-State supplies to registered persons",
  intrastate_registered: "Intra-State supplies to registered persons",
  interstate_unregistered: "Inter-State supplies to unregistered persons",
  intrastate_unregistered: "Intra-State supplies to unregistered persons",
};

/**
 * Turn the internal productNames set into a description an accountant can act on, and
 * surface a missing HSN explicitly — GSTN will not accept a blank HSN, so the row has to
 * announce that it needs a code rather than look like a normal line.
 */
function finaliseHsnRow(row) {
  const names = [...(row.productNames ?? [])];
  const { productNames, ...rest } = row;
  const missingHsn = !String(row.hsn ?? "").trim();
  const sample = `${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""}`;
  // Several products can share one legitimate HSN, so only the blank-code bucket is
  // described as missing a code.
  const description = names.length > 1
    ? `${names.length} products${missingHsn ? " without HSN" : ""}: ${sample}`
    : (names[0] ?? row.description ?? "");
  return { ...rest, description, productCount: names.length, missingHsn };
}

export function buildGstr1WorkingFromRegister(register) {
  const invoiceMap = new Map();
  const b2clMap = new Map();
  const b2csMap = new Map();
  const cdnrMap = new Map();
  const cdnurMap = new Map();
  const expMap = new Map();
  const hsnMap = new Map();
  const nilMap = new Map();

  const documents = groupRegisterByDocument(register);
  const b2clInvoiceNumbers = new Set(
    documents
      .filter((doc) => doc.documentType !== "credit_note"
        && !doc.buyerGstin
        && !doc.exportType
        && doc.supplyType === "interstate"
        && Math.abs(doc.invoiceValue) > B2CL_INVOICE_VALUE_THRESHOLD)
      .map((doc) => doc.invoiceNumber)
  );

  for (const row of register.rows) {
    const isCreditNote = row.documentType === "credit_note";
    const isNilRated = Number(row.gstRate) === 0;
    // Zero-rated exports are Table 6A, never a domestic B2C table and never the
    // nil-rated disclosure: "zero rated" and "nil rated" are different reliefs.
    const isExport = Boolean(row.exportType);
    // A credit note against an export is reported invoice-wise whatever its size;
    // the B2CL value threshold is a domestic rule.
    const cdnurEligible = isCreditNote && !row.buyerGstin && row.supplyType === "interstate"
      && (isExport || Math.abs(Number(row.originalInvoiceValue ?? 0)) > 100000);
    // A credit note reported invoice-wise in CDNR/CDNUR must NOT also reduce a
    // summary table, or the reduction is counted twice.
    const creditNoteReportedSeparately = isCreditNote && (row.buyerGstin || cdnurEligible);

    // Nil rated / exempt supplies are a separate disclosure (Table 8) and must
    // not inflate the taxable B2CS summary. Small B2C returns of nil-rated goods
    // are netted here — the same policy B2CS uses for taxable returns. Credit-note
    // rows carry a negative lineTotal, so adding it subtracts the return.
    // Without this, a 0%-rated return fell through every table (not Table 8, not
    // B2CS because it is nil-rated, not CDNR/CDNUR because the buyer is
    // unregistered), overstating exempt turnover and contradicting the HSN table.
    if (isNilRated && !creditNoteReportedSeparately && !isExport) {
      const key = nilRatedBucketKey(row);
      const bucket = nilMap.get(key) ?? { key, label: NIL_BUCKET_LABELS[key], nilRatedOrExempt: 0, nonGst: 0 };
      bucket.nilRatedOrExempt = money(bucket.nilRatedOrExempt + Number(row.lineTotal));
      nilMap.set(key, bucket);
    }

    if (isCreditNote && (row.buyerGstin || cdnurEligible)) {
      const targetMap = row.buyerGstin ? cdnrMap : cdnurMap;
      const note = targetMap.get(row.invoiceNumber) ?? {
        noteNumber: row.invoiceNumber,
        noteDate: row.invoiceDate,
        noteType: "C",
        buyerGstin: row.buyerGstin,
        customerName: row.customerName,
        placeOfSupply: row.placeOfSupply,
        originalInvoiceNumber: row.originalInvoiceNumber,
        originalInvoiceDate: row.originalInvoiceDate,
        taxableValue: 0,
        cgst: 0,
        sgst: 0,
        igst: 0,
        noteValue: 0,
      };
      for (const key of ["taxableValue", "cgst", "sgst", "igst", "noteValue"]) {
        const source = key === "noteValue" ? row.lineTotal : row[key];
        note[key] = Number((note[key] + Math.abs(Number(source))).toFixed(2));
      }
      targetMap.set(row.invoiceNumber, note);
    } else if (row.buyerGstin && !isCreditNote) {
      const invoice = invoiceMap.get(row.invoiceNumber) ?? { invoiceNumber: row.invoiceNumber, invoiceDate: row.invoiceDate, buyerGstin: row.buyerGstin, customerName: row.customerName, placeOfSupply: row.placeOfSupply, taxableValue: 0, cgst: 0, sgst: 0, igst: 0, postTaxDiscount: 0, invoiceValue: 0 };
      for (const key of ["taxableValue", "cgst", "sgst", "igst", "postTaxDiscount", "invoiceValue"]) invoice[key] = Number((invoice[key] + Number(key === "invoiceValue" ? row.lineTotal : key === "postTaxDiscount" ? row.discount : row[key])).toFixed(2));
      invoiceMap.set(row.invoiceNumber, invoice);
    } else if (isExport && !isCreditNote) {
      // Table 6A — one row per export invoice, carrying the shipping bill it left
      // India under. WPAY means IGST was charged and is reclaimed as a refund.
      const invoice = expMap.get(row.invoiceNumber) ?? {
        invoiceNumber: row.invoiceNumber, invoiceDate: row.invoiceDate, exportType: row.exportType,
        portCode: row.portCode, shippingBillNumber: row.shippingBillNumber, shippingBillDate: row.shippingBillDate,
        gstRate: row.gstRate, taxableValue: 0, igst: 0, invoiceValue: 0,
      };
      for (const field of ["taxableValue", "igst", "invoiceValue"]) invoice[field] = Number((invoice[field] + Number(field === "invoiceValue" ? row.lineTotal : row[field])).toFixed(2));
      expMap.set(row.invoiceNumber, invoice);
    } else if (!row.buyerGstin && b2clInvoiceNumbers.has(row.invoiceNumber)) {
      // Table 5 — inter-State supplies to unregistered persons above the
      // threshold are reported invoice-wise, not netted into B2CS.
      const invoice = b2clMap.get(row.invoiceNumber) ?? { invoiceNumber: row.invoiceNumber, invoiceDate: row.invoiceDate, customerName: row.customerName, placeOfSupply: row.placeOfSupply, gstRate: row.gstRate, taxableValue: 0, igst: 0, postTaxDiscount: 0, invoiceValue: 0 };
      for (const field of ["taxableValue", "igst", "postTaxDiscount", "invoiceValue"]) invoice[field] = Number((invoice[field] + Number(field === "invoiceValue" ? row.lineTotal : field === "postTaxDiscount" ? row.discount : row[field])).toFixed(2));
      b2clMap.set(row.invoiceNumber, invoice);
    } else if (!row.buyerGstin && !isNilRated) {
      const key = `${row.placeOfSupply}:${row.gstRate}`;
      const summary = b2csMap.get(key) ?? { placeOfSupply: row.placeOfSupply, gstRate: row.gstRate, taxableValue: 0, cgst: 0, sgst: 0, igst: 0, postTaxDiscount: 0, invoiceValue: 0 };
      for (const field of ["taxableValue", "cgst", "sgst", "igst", "postTaxDiscount", "invoiceValue"]) summary[field] = Number((summary[field] + Number(field === "invoiceValue" ? row.lineTotal : field === "postTaxDiscount" ? row.discount : row[field])).toFixed(2));
      b2csMap.set(key, summary);
    }
    const hsnKey = `${row.hsn}:${row.unit}:${row.gstRate}`;
    const hsn = hsnMap.get(hsnKey) ?? { hsn: row.hsn, description: row.description, unit: row.unit, uqc: toUqc(row.unit), gstRate: row.gstRate, quantity: 0, taxableValue: 0, cgst: 0, sgst: 0, igst: 0, postTaxDiscount: 0, totalValue: 0, productNames: new Set() };
    // Products with no HSN all collapse into one bucket keyed on an empty code. Keeping
    // only the first product's name made the row read as if it were that single product
    // (e.g. "Parle-G Biscuit, qty 8" when the 8 units spanned three products), so track
    // every name and relabel the group below.
    if (row.description) hsn.productNames.add(String(row.description));
    hsn.quantity = Number((hsn.quantity + Number(row.quantity)).toFixed(3));
    for (const field of ["taxableValue", "cgst", "sgst", "igst", "postTaxDiscount", "totalValue"]) hsn[field] = Number((hsn[field] + Number(field === "totalValue" ? row.lineTotal : field === "postTaxDiscount" ? row.discount : row[field])).toFixed(2));
    hsnMap.set(hsnKey, hsn);
  }
  return {
    schemaVersion: "artha-gstr1-working-v3",
    filingWarning: "Accountant working papers only; review GSTN classification before filing. Registered credit notes are separated as CDNR; eligible large interstate unregistered notes as CDNUR; smaller B2C returns are netted into B2CS, and nil-rated B2C returns are netted into Table 8 so it reconciles with the HSN summary. Table 8 groups nil-rated and exempt supplies together — splitting nil / exempt / non-GST needs a per-item legal classification the catalogue does not carry. Heavy returns can net a bucket below zero; GSTN will not accept a negative disclosure, so review any negative figure before filing. Exports are reported in Table 6A (EXP) with their shipping bill; confirm the port code and shipping bill number against the customs record before filing, because a 6A row without them is rejected.",
    from: register.from,
    to: register.to,
    b2b: [...invoiceMap.values()],
    b2cl: [...b2clMap.values()],
    b2cs: [...b2csMap.values()],
    cdnr: [...cdnrMap.values()],
    cdnur: [...cdnurMap.values()],
    exports: [...expMap.values()],
    nilRated: [...nilMap.values()],
    hsn: [...hsnMap.values()].map(finaliseHsnRow),
    documentSeries: buildDocumentSeries(register),
  };
}

/**
 * Table 13 — the series of documents issued in the period. Cancelled bills keep
 * their number, so the range has to be built from every document the shop
 * issued, not just the ones that survived.
 */
export function buildDocumentSeries(register) {
  const series = new Map();
  for (const document of [...(register.documents ?? []), ...groupRegisterByDocument(register)]) {
    const prefix = String(document.invoiceNumber ?? "").replace(/\d+$/, "");
    const entry = series.get(prefix) ?? { prefix, from: null, to: null, totalIssued: 0, cancelled: 0, seen: new Set() };
    if (entry.seen.has(document.invoiceNumber)) continue;
    entry.seen.add(document.invoiceNumber);
    entry.totalIssued += 1;
    if (document.cancelled) entry.cancelled += 1;
    if (!entry.from || document.invoiceNumber < entry.from) entry.from = document.invoiceNumber;
    if (!entry.to || document.invoiceNumber > entry.to) entry.to = document.invoiceNumber;
    series.set(prefix, entry);
  }
  return [...series.values()].map(({ seen, ...entry }) => ({ ...entry, net: entry.totalIssued - entry.cancelled }));
}

/**
 * GSTR-3B working summary. Only the outward-supply side is derivable from POS
 * data: input tax credit (Table 4) comes from purchase invoices the shop's
 * accountant reconciles against GSTR-2B, so it is deliberately not guessed here.
 */
export function buildGstr3bFromRegister(register) {
  const outward = { taxableValue: 0, igst: 0, cgst: 0, sgst: 0 };
  const zeroRated = { taxableValue: 0, igst: 0, cgst: 0, sgst: 0 };
  const nilRatedExempt = { value: 0 };
  const nonGst = { value: 0 };
  const interStateUnregistered = new Map();

  for (const row of register.rows) {
    const isNilRated = Number(row.gstRate) === 0;
    // A zero-rated export is 3.1(b). It is not 3.1(a), and under an LUT it is not
    // the nil-rated/exempt line either — those are different reliefs that a filer
    // cannot net together. Table 3.2 is for unregistered buyers inside India, so
    // an export never belongs there whatever its place of supply says.
    if (row.exportType) {
      zeroRated.taxableValue = money(zeroRated.taxableValue + Number(row.taxableValue));
      zeroRated.igst = money(zeroRated.igst + Number(row.igst));
      continue;
    }
    if (isNilRated) {
      nilRatedExempt.value = money(nilRatedExempt.value + Number(row.lineTotal));
      continue;
    }
    // Credit notes carry negative values, so returns reduce the liability here.
    outward.taxableValue = money(outward.taxableValue + Number(row.taxableValue));
    outward.igst = money(outward.igst + Number(row.igst));
    outward.cgst = money(outward.cgst + Number(row.cgst));
    outward.sgst = money(outward.sgst + Number(row.sgst));

    if (row.supplyType === "interstate" && !row.buyerGstin) {
      const entry = interStateUnregistered.get(row.placeOfSupply) ?? { placeOfSupply: row.placeOfSupply, taxableValue: 0, igst: 0 };
      entry.taxableValue = money(entry.taxableValue + Number(row.taxableValue));
      entry.igst = money(entry.igst + Number(row.igst));
      interStateUnregistered.set(row.placeOfSupply, entry);
    }
  }

  return {
    schemaVersion: "artha-gstr3b-working-v1",
    filingWarning: "Outward supplies only. Input tax credit (Table 4) must be reconciled against GSTR-2B from purchase invoices and is intentionally not derived from POS data. Zero-rated exports are shown at 3.1(b); IGST paid on a with-payment export is included in the liability here and is claimed back separately as a refund.",
    from: register.from,
    to: register.to,
    outwardSupplies: {
      "3.1(a)": { label: "Outward taxable supplies (other than zero rated, nil rated and exempted)", ...outward },
      "3.1(b)": { label: "Outward taxable supplies (zero rated)", ...zeroRated },
      "3.1(c)": { label: "Other outward supplies (nil rated, exempted)", taxableValue: nilRatedExempt.value, igst: 0, cgst: 0, sgst: 0 },
      "3.1(e)": { label: "Non-GST outward supplies", taxableValue: nonGst.value, igst: 0, cgst: 0, sgst: 0 },
    },
    interStateSuppliesToUnregistered: [...interStateUnregistered.values()],
    taxPayable: {
      igst: money(outward.igst + zeroRated.igst),
      cgst: outward.cgst,
      sgst: outward.sgst,
      total: money(outward.igst + zeroRated.igst + outward.cgst + outward.sgst),
    },
  };
}

function assertSingleRegistrationScope(register) {
  if (!register.registrationScope?.filingScopeRequired) return;
  const error = new AppError("Select one seller GSTIN before generating GST return working papers", 422, "SELLER_GSTIN_SCOPE_REQUIRED");
  error.publicData = { registrations: register.registrationScope.registrations };
  throw error;
}

export async function getGstr1WorkingPapers(shopId, query = {}) {
  const register = await getGstInvoiceRegister(shopId, query);
  assertSingleRegistrationScope(register);
  return { ...buildGstr1WorkingFromRegister(register), registrationScope: register.registrationScope };
}

export async function getGstr3bWorkingPapers(shopId, query = {}) {
  const register = await getGstInvoiceRegister(shopId, query);
  assertSingleRegistrationScope(register);
  return { ...buildGstr3bFromRegister(register), registrationScope: register.registrationScope };
}

/**
 * GST returns are filed per registration, so a shop trading from two states files
 * two GSTR-1s and two GSTR-3Bs. getGstr1WorkingPapers/getGstr3bWorkingPapers
 * deliberately refuse an unscoped register (SELLER_GSTIN_SCOPE_REQUIRED) so two
 * registrations can never be merged into one return. That refusal is correct, but
 * on its own it leaves the operator to discover their own GSTINs and re-run every
 * export once per registration, tracking coverage by hand.
 *
 * This builds the whole set in one pass and then proves the split is lossless:
 * every register row lands in exactly one registration, and the per-registration
 * totals re-add to the unscoped register totals. A partition that quietly dropped
 * rows would understate liability, so the reconciliation ships in the payload
 * rather than living only in a test.
 *
 * Bills carrying no seller GSTIN are kept in their own bucket instead of being
 * spread across registrations or dropped. They belong to no registration and
 * cannot be filed under one, so they block the run where the operator can see them.
 */
const UNREGISTERED_GSTIN_KEY = "";

function normaliseGstinKey(value) {
  return String(value ?? "").trim().toUpperCase();
}

function sumRegisterRows(rows) {
  const totals = { rowCount: rows.length, taxableValue: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 0 };
  for (const row of rows) {
    totals.taxableValue += Number(row.taxableValue) || 0;
    totals.cgst += Number(row.cgst) || 0;
    totals.sgst += Number(row.sgst) || 0;
    totals.igst += Number(row.igst) || 0;
    totals.lineTotal += Number(row.lineTotal) || 0;
  }
  totals.taxableValue = money(totals.taxableValue);
  totals.cgst = money(totals.cgst);
  totals.sgst = money(totals.sgst);
  totals.igst = money(totals.igst);
  totals.lineTotal = money(totals.lineTotal);
  totals.totalTax = money(totals.cgst + totals.sgst + totals.igst);
  return totals;
}

function groupBySellerGstin(entries) {
  const grouped = new Map();
  for (const entry of entries ?? []) {
    const key = normaliseGstinKey(entry.sellerGstin);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(entry);
  }
  return grouped;
}

export function buildMultiGstinFilingRun(register) {
  const rowsByGstin = groupBySellerGstin(register.rows);
  const documentsByGstin = groupBySellerGstin(register.documents);

  // A registration whose documents were all cancelled still has a return to file,
  // so the key set is the union of both sides rather than the priced rows alone.
  const gstins = [...new Set([...rowsByGstin.keys(), ...documentsByGstin.keys()])]
    .filter((key) => key !== UNREGISTERED_GSTIN_KEY)
    .sort();

  const registrations = gstins.map((sellerGstin) => {
    const rows = rowsByGstin.get(sellerGstin) ?? [];
    const documents = documentsByGstin.get(sellerGstin) ?? [];
    const identity = rows[0] ?? {};
    const validation = validateGstin(sellerGstin);
    // The builders read only from/to/rows/documents, so a scoped register is a
    // faithful input rather than a stub of one.
    const scoped = { from: register.from, to: register.to, rows, documents, rowCount: rows.length };
    return {
      sellerGstin,
      sellerLegalName: identity.sellerLegalName || "",
      sellerTradeName: identity.sellerTradeName || "",
      stateCode: identity.sellerStateCode || (validation.valid ? validation.stateCode : ""),
      formatValid: validation.valid,
      formatReason: validation.valid ? null : validation.reason,
      invoiceCount: new Set(rows.map((row) => row.invoiceNumber)).size,
      totals: sumRegisterRows(rows),
      gstr1: buildGstr1WorkingFromRegister(scoped),
      gstr3b: buildGstr3bFromRegister(scoped),
      documentSeries: buildDocumentSeries(scoped),
    };
  });

  const unregisteredRows = rowsByGstin.get(UNREGISTERED_GSTIN_KEY) ?? [];
  const unregisteredDocuments = documentsByGstin.get(UNREGISTERED_GSTIN_KEY) ?? [];
  const unregisteredInvoiceNumbers = [...new Set(unregisteredRows.map((row) => row.invoiceNumber))].sort();
  const unregistered = {
    rowCount: unregisteredRows.length,
    invoiceCount: unregisteredInvoiceNumbers.length,
    documentCount: unregisteredDocuments.length,
    totals: sumRegisterRows(unregisteredRows),
    invoiceNumbers: unregisteredInvoiceNumbers,
    warning: unregisteredRows.length > 0
      ? "These invoices carry no seller GSTIN, so they belong to no registration and cannot be filed. Set the GSTIN on the billing location and reissue them, or agree an exclusion with your accountant."
      : null,
  };

  const registerTotals = sumRegisterRows(register.rows ?? []);
  const summed = [...registrations.map((registration) => registration.totals), unregistered.totals].reduce((accumulator, totals) => ({
    rowCount: accumulator.rowCount + totals.rowCount,
    taxableValue: money(accumulator.taxableValue + totals.taxableValue),
    cgst: money(accumulator.cgst + totals.cgst),
    sgst: money(accumulator.sgst + totals.sgst),
    igst: money(accumulator.igst + totals.igst),
    lineTotal: money(accumulator.lineTotal + totals.lineTotal),
    totalTax: money(accumulator.totalTax + totals.totalTax),
  }), { rowCount: 0, taxableValue: 0, cgst: 0, sgst: 0, igst: 0, lineTotal: 0, totalTax: 0 });

  const differences = {
    rowCount: summed.rowCount - registerTotals.rowCount,
    taxableValue: money(summed.taxableValue - registerTotals.taxableValue),
    cgst: money(summed.cgst - registerTotals.cgst),
    sgst: money(summed.sgst - registerTotals.sgst),
    igst: money(summed.igst - registerTotals.igst),
    lineTotal: money(summed.lineTotal - registerTotals.lineTotal),
    totalTax: money(summed.totalTax - registerTotals.totalTax),
  };
  // Rounding each bucket to paise before re-adding can leave a sub-paise trail on a
  // long register, so the balance test allows under half a paise per field and
  // still reports the exact difference rather than hiding it.
  const balanced = differences.rowCount === 0
    && Object.entries(differences).every(([field, value]) => field === "rowCount" || Math.abs(value) < 0.005);

  return {
    schemaVersion: "artha-gst-filing-run-v1",
    from: register.from,
    to: register.to,
    registrationCount: registrations.length,
    registrations,
    unregistered,
    reconciliation: { balanced, register: registerTotals, summed, differences },
    // An empty period has nothing to file, so it is not "ready" — a nil return is
    // filed on the portal, not from a working-paper run, and reporting an empty
    // month as ready invites a green tick over a period nobody has billed in.
    filingReady: registrations.length > 0
      && balanced
      && unregistered.rowCount === 0
      && registrations.every((registration) => registration.formatValid),
    filingWarning: "One GSTR-1 and one GSTR-3B per registration. Input tax credit is not derived from POS data; reconcile Table 4 against GSTR-2B with your accountant before filing.",
  };
}

export async function getMultiGstinFilingRun(shopId, query = {}) {
  // Covering every registration is the whole point, so a caller-supplied
  // sellerGstin would defeat it; the single-scope routes already serve that case.
  const { sellerGstin, ...unscoped } = query;
  const register = await getGstInvoiceRegister(shopId, unscoped);
  return { ...buildMultiGstinFilingRun(register), generatedAt: new Date().toISOString() };
}

export function filingRunToCsv(run) {
  const labels = ["Seller GSTIN", "Legal Name", "Trade Name", "State", "GSTIN Valid", "Invoices", "Line Rows", "Taxable Value", "CGST", "SGST", "IGST", "Total Tax", "Invoice Value"];
  const line = (label, legalName, tradeName, stateCode, valid, invoiceCount, totals) => [
    label, legalName, tradeName, stateCode, valid, invoiceCount,
    totals.rowCount, totals.taxableValue, totals.cgst, totals.sgst, totals.igst, totals.totalTax, totals.lineTotal,
  ];
  const rows = run.registrations.map((registration) => line(
    registration.sellerGstin, registration.sellerLegalName, registration.sellerTradeName,
    registration.stateCode, registration.formatValid ? "yes" : "no", registration.invoiceCount, registration.totals,
  ));
  if (run.unregistered.rowCount > 0) {
    rows.push(line("(no seller GSTIN)", "", "", "", "no", run.unregistered.invoiceCount, run.unregistered.totals));
  }
  rows.push(line("Register total", "", "", "", "", "", run.reconciliation.register));
  rows.push(line(run.reconciliation.balanced ? "Reconciliation: balanced" : "Reconciliation: OUT OF BALANCE", "", "", "", "", "", run.reconciliation.differences));
  return [labels.join(","), ...rows.map((row) => row.map(csvCell).join(","))].join("\r\n");
}

export function gstr1WorkingToCsv(working) {
  const header = ["Section", "Document Number", "Document Date", "Buyer GSTIN", "Place of Supply", "Original Invoice Number", "Original Invoice Date", "HSN", "Description", "Unit", "UQC", "GST Rate", "Quantity", "Taxable Value", "CGST", "SGST", "IGST", "Post-tax Discount", "Invoice/Note Value"];
  const rows = [
    ...working.b2b.map((row) => ["B2B", row.invoiceNumber, row.invoiceDate, row.buyerGstin, row.placeOfSupply, "", "", "", row.customerName, "", "", "", "", row.taxableValue, row.cgst, row.sgst, row.igst, row.postTaxDiscount, row.invoiceValue]),
    ...(working.b2cl ?? []).map((row) => ["B2CL", row.invoiceNumber, row.invoiceDate, "", row.placeOfSupply, "", "", "", row.customerName, "", "", row.gstRate, "", row.taxableValue, "", "", row.igst, row.postTaxDiscount, row.invoiceValue]),
    ...working.b2cs.map((row) => ["B2CS", "", "", "", row.placeOfSupply, "", "", "", "", "", "", row.gstRate, "", row.taxableValue, row.cgst, row.sgst, row.igst, row.postTaxDiscount, row.invoiceValue]),
    ...(working.cdnr ?? []).map((row) => ["CDNR", row.noteNumber, row.noteDate, row.buyerGstin, row.placeOfSupply, row.originalInvoiceNumber, row.originalInvoiceDate, "", row.customerName, "", "", "", "", row.taxableValue, row.cgst, row.sgst, row.igst, "", row.noteValue]),
    ...(working.cdnur ?? []).map((row) => ["CDNUR", row.noteNumber, row.noteDate, "", row.placeOfSupply, row.originalInvoiceNumber, row.originalInvoiceDate, "", row.customerName, "", "", "", "", row.taxableValue, row.cgst, row.sgst, row.igst, "", row.noteValue]),
    ...(working.nilRated ?? []).map((row) => ["NIL/EXEMPT", "", "", "", "", "", "", "", row.label, "", "", "", "", row.nilRatedOrExempt, "", "", "", "", row.nilRatedOrExempt]),
    ...working.hsn.map((row) => ["HSN", "", "", "", "", "", "", row.hsn, row.description, row.unit, row.uqc, row.gstRate, row.quantity, row.taxableValue, row.cgst, row.sgst, row.igst, row.postTaxDiscount, row.totalValue]),
    ...(working.documentSeries ?? []).map((row) => ["DOC-SERIES", `${row.from} - ${row.to}`, "", "", "", "", "", "", `${row.totalIssued} issued, ${row.cancelled} cancelled`, "", "", "", row.net, "", "", "", "", "", ""]),
  ];
  return [header.join(","), ...rows.map((row) => row.map(csvCell).join(","))].join("\r\n");
}

function canonicalPayload(bill, shop) {
  const seller = billSellerIdentity(bill, shop);
  const snapshot = buildInvoiceTaxSnapshot(bill, seller.sellerStateCode || "");
  return {
    schemaVersion: "kiranaos-gst-sandbox-v1",
    seller: { legalName: seller.sellerLegalName, tradeName: seller.sellerTradeName, gstin: seller.sellerGstin, stateCode: seller.sellerStateCode, address: seller.sellerAddress, city: seller.sellerCity },
    invoice: { number: bill.billNo, date: bill.businessDate.toISOString(), type: bill.billType, documentType: bill.billType === "sales_return" ? "credit_note" : "invoice", documentTypeCode: bill.billType === "sales_return" ? "CRN" : "INV", originalInvoiceId: bill.returnOfBillId ?? null, customerName: bill.customerName, buyerGstin: bill.buyerGstin, buyerStateCode: bill.buyerStateCode, buyerAddress: bill.buyerAddress, taxableValue: snapshot.taxableValue, tax: snapshot.tax, invoiceDiscount: snapshot.discount, grossValue: snapshot.grossInvoiceValue, total: snapshot.netInvoiceValue },
    items: snapshot.lines.map(({ item, tax, discount, grossLineTotal, netLineTotal }) => ({ name: item.name, hsn: item.hsn || item.product?.hsn || null, quantity: item.quantity, unit: item.enteredUnit, gstRate: item.gstRate, taxableValue: tax.taxableValue, cgst: tax.cgst, sgst: tax.sgst, igst: tax.igst, grossValue: grossLineTotal, invoiceDiscount: discount, total: netLineTotal })),
  };
}

export async function createSandboxEInvoice(shopId, billId) {
  if (env.GST_PROVIDER !== "sandbox") throw new AppError("GST sandbox provider is not enabled", 503, "GST_PROVIDER_NOT_CONFIGURED");
  const [shop, bill] = await Promise.all([
    db.shop.findUnique({ where: { id: shopId } }),
    db.bill.findFirst({ where: { id: billId, shopId, status: "active" }, include: { items: { include: { product: { select: { hsn: true } } } } } }),
  ]);
  if (!bill) throw new AppError("Bill not found", 404, "BILL_NOT_FOUND");
  if (bill.billType !== "gst_invoice") throw new AppError("Only GST invoices can be prepared for e-invoice submission", 409, "GST_INVOICE_REQUIRED");
  const seller = billSellerIdentity(bill, shop);
  if (!seller.registrationValid) throw new AppError("The invoice seller snapshot does not contain a valid GSTIN", 422, "INVALID_SELLER_GSTIN");
  const missing = bill.items.filter((item) => Number(item.gstRate) > 0 && !validateHsn(item.hsn || item.product?.hsn).valid);
  if (missing.length) throw new AppError("Every taxable invoice item needs a valid 4, 6 or 8 digit HSN", 422, "INVOICE_HSN_INCOMPLETE");
  const payload = canonicalPayload(bill, shop);
  const payloadJson = JSON.stringify(payload);
  const payloadHash = crypto.createHash("sha256").update(payloadJson).digest("hex");
  const externalReference = `SANDBOX-${crypto.randomUUID()}`;
  return db.complianceDocument.upsert({
    where: { billId_documentType: { billId, documentType: "e_invoice" } },
    create: { shopId, billId, documentType: "e_invoice", provider: "sandbox", status: "sandbox_only", externalReference, payloadHash, payloadJson, responseJson: JSON.stringify({ warning: "Not submitted to GSTN; not a legal IRN" }) },
    update: { provider: "sandbox", status: "sandbox_only", externalReference, payloadHash, payloadJson, responseJson: JSON.stringify({ warning: "Not submitted to GSTN; not a legal IRN" }), errorMessage: null },
  });
}

async function loadValidatedInvoice(shopId, billId) {
  const [shop, bill] = await Promise.all([
    db.shop.findUnique({ where: { id: shopId } }),
    db.bill.findFirst({ where: { id: billId, shopId, status: "active" }, include: { items: { include: { product: { select: { hsn: true } } } } } }),
  ]);
  if (!bill) throw new AppError("Bill not found", 404, "BILL_NOT_FOUND");
  if (bill.billType !== "gst_invoice") throw new AppError("Only GST invoices can be submitted", 409, "GST_INVOICE_REQUIRED");
  const seller = billSellerIdentity(bill, shop);
  if (!seller.registrationValid) throw new AppError("The invoice seller snapshot does not contain a valid GSTIN", 422, "INVALID_SELLER_GSTIN");
  const missing = bill.items.filter((item) => Number(item.gstRate) > 0 && !validateHsn(item.hsn || item.product?.hsn).valid);
  if (missing.length) throw new AppError("Every taxable invoice item needs a valid 4, 6 or 8 digit HSN", 422, "INVOICE_HSN_INCOMPLETE");
  return { shop, bill, seller };
}

export async function submitEInvoice(shopId, billId) {
  if (env.GST_PROVIDER !== "gsp_http") throw new AppError("Certified GSP submission is not configured", 503, "GST_LEGAL_PROVIDER_NOT_READY");
  const { shop, bill } = await loadValidatedInvoice(shopId, billId);
  const payload = canonicalPayload(bill, shop);
  payload.schemaVersion = "kiranaos-gst-provider-v1";
  const payloadJson = JSON.stringify(payload);
  const payloadHash = crypto.createHash("sha256").update(payloadJson).digest("hex");
  const existing = await db.complianceDocument.findUnique({ where: { billId_documentType: { billId, documentType: "e_invoice" } } });
  if (existing?.status === "accepted" && existing.externalReference) return existing;
  if (["submitting", "submitted"].includes(existing?.status)) throw new AppError("This invoice submission is already in progress", 409, "GST_SUBMISSION_IN_PROGRESS");

  let document;
  if (existing) {
    const claimed = await db.complianceDocument.updateMany({
      where: { id: existing.id, status: existing.status },
      data: { provider: env.GST_PROVIDER_LEGAL_NAME, status: "submitting", payloadHash, payloadJson, errorMessage: null },
    });
    if (claimed.count !== 1) throw new AppError("This invoice submission is already in progress", 409, "GST_SUBMISSION_IN_PROGRESS");
    document = await db.complianceDocument.findUnique({ where: { id: existing.id } });
  } else {
    try {
      document = await db.complianceDocument.create({
        data: { shopId, billId, documentType: "e_invoice", provider: env.GST_PROVIDER_LEGAL_NAME, status: "submitting", payloadHash, payloadJson },
      });
    } catch (error) {
      if (error?.code === "P2002") throw new AppError("This invoice submission is already in progress", 409, "GST_SUBMISSION_IN_PROGRESS");
      throw error;
    }
  }

  try {
    const result = await submitEInvoiceToGsp(payload, { idempotencyKey: `e-invoice:${shopId}:${billId}` });
    return await db.complianceDocument.update({
      where: { id: document.id },
      data: { status: "accepted", externalReference: result.externalReference, acknowledgementNo: result.acknowledgementNo, responseJson: JSON.stringify(result.response), errorMessage: null },
    });
  } catch (error) {
    await db.complianceDocument.update({
      where: { id: document.id },
      data: { status: "failed", responseJson: error?.providerResponse ? JSON.stringify(error.providerResponse) : null, errorMessage: String(error?.message || "GSP submission failed").slice(0, 1000) },
    }).catch(() => {});
    throw error;
  }
}

function canonicalEWayPayload(bill, shop, transport) {
  const seller = billSellerIdentity(bill, shop);
  const snapshot = buildInvoiceTaxSnapshot(bill, seller.sellerStateCode || "");
  return {
    schemaVersion: "kiranaos-eway-provider-v1",
    supplyType: "outward",
    seller: { legalName: seller.sellerLegalName, tradeName: seller.sellerTradeName, gstin: seller.sellerGstin, stateCode: seller.sellerStateCode, address: seller.sellerAddress, city: seller.sellerCity },
    buyer: { name: bill.customerName, gstin: bill.buyerGstin, stateCode: bill.buyerStateCode, address: bill.buyerAddress },
    invoice: { number: bill.billNo, date: bill.businessDate.toISOString(), type: bill.billType, taxableValue: snapshot.taxableValue, tax: snapshot.tax, invoiceDiscount: snapshot.discount, grossValue: snapshot.grossInvoiceValue, total: snapshot.netInvoiceValue },
    transport: {
      mode: transport.transportMode,
      transporterId: transport.transporterId || null,
      transporterName: transport.transporterName || null,
      vehicleNumber: transport.vehicleNumber ? transport.vehicleNumber.toUpperCase().replaceAll(" ", "") : null,
      vehicleType: transport.vehicleType,
      distanceKm: transport.distanceKm,
      documentNumber: transport.transportDocumentNumber || null,
      documentDate: transport.transportDocumentDate || null,
      deliveryAddress: transport.deliveryAddress,
    },
    items: snapshot.lines.map(({ item, tax, discount, grossLineTotal, netLineTotal }) => ({ name: item.name, hsn: item.hsn || item.product?.hsn || null, quantity: item.quantity, unit: item.enteredUnit, gstRate: item.gstRate, taxableValue: tax.taxableValue, cgst: tax.cgst, sgst: tax.sgst, igst: tax.igst, grossValue: grossLineTotal, invoiceDiscount: discount, total: netLineTotal })),
  };
}

async function buildEWayPayload(shopId, billId, transport) {
  const { shop, bill } = await loadValidatedInvoice(shopId, billId);
  return canonicalEWayPayload(bill, shop, transport);
}

export async function createEWayBillDraft(shopId, billId, transport) {
  const payload = await buildEWayPayload(shopId, billId, transport);
  const payloadJson = JSON.stringify(payload);
  const payloadHash = crypto.createHash("sha256").update(payloadJson).digest("hex");
  const externalReference = `DRAFT-${crypto.randomUUID()}`;
  const existing = await db.complianceDocument.findUnique({ where: { billId_documentType: { billId, documentType: "e_way_bill" } } });
  if (["submitting", "submitted"].includes(existing?.status)) {
    throw new AppError("This e-way bill submission is already in progress", 409, "GST_SUBMISSION_IN_PROGRESS");
  }
  if (existing?.status === "accepted" && existing.externalReference && !existing.externalReference.startsWith("DRAFT-")) {
    throw new AppError("A legal e-way bill already exists for this invoice", 409, "EWAY_BILL_ALREADY_ACCEPTED");
  }
  return db.complianceDocument.upsert({
    where: { billId_documentType: { billId, documentType: "e_way_bill" } },
    create: { shopId, billId, documentType: "e_way_bill", provider: "kiranaos_draft", status: "sandbox_only", externalReference, payloadHash, payloadJson, responseJson: JSON.stringify({ warning: "Transport record only; no legal e-way bill number was created" }) },
    update: { provider: "kiranaos_draft", status: "sandbox_only", externalReference, acknowledgementNo: null, payloadHash, payloadJson, responseJson: JSON.stringify({ warning: "Transport record only; no legal e-way bill number was created" }), errorMessage: null },
  });
}

export async function submitEWayBill(shopId, billId, transport) {
  if (env.GST_PROVIDER !== "gsp_http") throw new AppError("Certified GSP submission is not configured", 503, "GST_LEGAL_PROVIDER_NOT_READY");
  const payload = await buildEWayPayload(shopId, billId, transport);
  const payloadJson = JSON.stringify(payload);
  const payloadHash = crypto.createHash("sha256").update(payloadJson).digest("hex");
  const existing = await db.complianceDocument.findUnique({ where: { billId_documentType: { billId, documentType: "e_way_bill" } } });
  if (existing?.status === "accepted" && existing.externalReference && !existing.externalReference.startsWith("DRAFT-")) return existing;
  if (["submitting", "submitted"].includes(existing?.status)) throw new AppError("This e-way bill submission is already in progress", 409, "GST_SUBMISSION_IN_PROGRESS");
  const document = await db.complianceDocument.upsert({
    where: { billId_documentType: { billId, documentType: "e_way_bill" } },
    create: { shopId, billId, documentType: "e_way_bill", provider: env.GST_PROVIDER_LEGAL_NAME, status: "submitting", payloadHash, payloadJson },
    update: { provider: env.GST_PROVIDER_LEGAL_NAME, status: "submitting", payloadHash, payloadJson, errorMessage: null },
  });
  try {
    const result = await submitEWayBillToGsp(payload, { idempotencyKey: `e-way-bill:${shopId}:${billId}` });
    return await db.complianceDocument.update({
      where: { id: document.id },
      data: { status: "accepted", externalReference: result.externalReference, acknowledgementNo: result.acknowledgementNo, responseJson: JSON.stringify(result.response), errorMessage: null },
    });
  } catch (error) {
    await db.complianceDocument.update({
      where: { id: document.id },
      data: { status: "failed", responseJson: error?.providerResponse ? JSON.stringify(error.providerResponse) : null, errorMessage: String(error?.message || "GSP submission failed").slice(0, 1000) },
    }).catch(() => {});
    throw error;
  }
}
