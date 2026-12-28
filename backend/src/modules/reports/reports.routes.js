import { drawerSessions } from "./drawer-sessions.js";
import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { requireDeviceActivated } from "../devices/device.middleware.js";
import { requireOwnerPin, requireShop } from "../../middleware/permissions.js";
import { requireContinuityAction, requireFeature } from "../feature-gates/featureGate.middleware.js";
import { validate, validateQuery } from "../../middleware/validate.js";
import {
  dailyClosingSchema,
  dailyClosingDrawerCountsSchema,
  dailyClosingSnapshotSchema,
  exportListSchema,
  exportReportSchema,
  overrideDailyClosingSnapshotSchema,
  inventoryHealthSchema,
  monthlyBreakdownSchema,
  paymentModesSchema,
  pnlQuerySchema,
  salesSummarySchema,
  staffSalesSchema,
  topProductsSchema,
  udharAgeingSchema,
} from "./reports.schema.js";
import * as ctrl from "./reports.controller.js";
import { requireLocationAccess } from "../stores/location-access.service.js";

const router = Router();
router.use(requireAuth, requireShop, requireDeviceActivated());
router.use(requireLocationAccess("view"));
router.use("/drawer-sessions", drawerSessions);

// Shopkeeper operational dashboard reports. They are shop-scoped and exclude cancelled
// bills; estimates (kacha bills) count as sales everywhere except the GST report.
router.get("/daily-closing", validateQuery(dailyClosingSchema), ctrl.dailyClosing);
router.get("/daily-closing/drawer-counts", validateQuery(dailyClosingDrawerCountsSchema), ctrl.listDailyClosingDrawerCounts);
router.post("/daily-closing/snapshot", requireRole("owner", "admin"), validate(dailyClosingSnapshotSchema), ctrl.createDailyClosingSnapshot);
router.post("/daily-closing/:date/lock", requireRole("owner", "admin"), ctrl.lockDailyClosingSnapshot);
router.post(
  "/daily-closing/:date/override-refresh",
  requireRole("owner", "admin"),
  requireOwnerPin,
  validate(overrideDailyClosingSnapshotSchema),
  ctrl.overrideRefreshDailyClosingSnapshot
);
router.get("/sales-summary", validateQuery(salesSummarySchema), ctrl.salesSummary);
router.get("/payment-modes", requireFeature("payment_mode_reports"), validateQuery(paymentModesSchema), ctrl.paymentModes);
router.get("/udhar-ageing", requireFeature("advanced_udhar_reports"), validateQuery(udharAgeingSchema), ctrl.udharAgeing);
router.get("/top-products", requireRole("owner"), validateQuery(topProductsSchema), ctrl.topProducts);
router.get("/inventory-health", requireFeature("advanced_inventory"), validateQuery(inventoryHealthSchema), ctrl.inventoryHealth);

// Staff-wise sales uses server-trusted Bill.createdByUserId and keeps legacy bills in an Unknown bucket.
router.get("/staff-sales", requireRole("owner", "admin"), requireFeature("staff_performance_report"), validateQuery(staffSalesSchema), ctrl.staffSales);

// Profit/cost-sensitive reports remain owner-only.
router.get("/gst", requireFeature("gst_reports"), validateQuery(pnlQuerySchema), ctrl.gstReport);
router.get("/pnl", requireRole("owner"), requireFeature("profit_estimate"), validateQuery(pnlQuerySchema), ctrl.pnl);
router.get("/monthly-breakdown", requireRole("owner"), requireFeature("monthly_reports"), validateQuery(monthlyBreakdownSchema), ctrl.monthlyBreakdown);

// Backward-compatible existing operational summary.
router.get("/payment-summary", ctrl.paymentSummary);

// Owner/admin diagnostic only: proves whether the append-only accounting journal
// can safely replace operational-table/snapshot reads. It does not switch report authority.
router.get("/financial-ledger-reconciliation", requireRole("owner", "admin"), ctrl.financialLedgerReconciliation);

// Async report export jobs. POST/cancel require owner PIN; list/status/download are owner/admin-only and shop-scoped.
router.post("/exports", requireRole("owner", "admin"), requireOwnerPin, requireContinuityAction("export_data"), validate(exportReportSchema), ctrl.createReportExportJob);
router.get("/exports", requireRole("owner", "admin"), validateQuery(exportListSchema), ctrl.listReportExportJobs);
router.get("/exports/:jobId/download", requireRole("owner", "admin"), ctrl.downloadReportExportJob);
router.get("/exports/:jobId", requireRole("owner", "admin"), ctrl.getReportExportJob);
router.post("/exports/:jobId/cancel", requireRole("owner", "admin"), requireOwnerPin, ctrl.cancelReportExportJob);

// Export endpoints contain sensitive business data.
// Gated exactly like POST /exports above: requireContinuityAction enforces
// csv_import_export while the shop is entitled, and still lets a LAPSED shop take
// its own data away. Without it these three were the whole paid export feature,
// reachable on any plan by asking for the CSV directly instead of the export job.
router.get("/export/bills", requireOwnerPin, requireContinuityAction("export_data"), ctrl.exportBills);
router.get("/export/stock", requireOwnerPin, requireContinuityAction("export_data"), ctrl.exportStock);
router.get("/export/udhar", requireOwnerPin, requireContinuityAction("export_data"), ctrl.exportUdhar);

export default router;
