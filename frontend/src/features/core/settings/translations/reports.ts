export const reportsEn = {
  "drawer.title": "Cashier shift · this till",
  "drawer.refresh": "Refresh",
  "drawer.offline": "Connect to review and record shifts. Daily closing is still available below.",
  "drawer.changed": "The drawer changed. Check the updated totals before submitting again.",
  "drawer.failed": "Could not confirm the shift. Refresh to check its status.",
  "drawer.loading": "Checking this till…",
  "drawer.occupied": "Another cashier has this drawer open. Ask them or a manager to close it.",
  "drawer.help": "Sync before closing. Cash sales and refunds for this cashier on this till are automatic. Enter other cash here, including credit collections and expenses. These entries only reconcile this shift.",
  "drawer.opening": "Opening cash",
  "drawer.sales": "Net cash sales",
  "drawer.in": "Other cash in",
  "drawer.out": "Other cash out",
  "drawer.count": "Counted cash",
  "drawer.note": "Handover note (optional)",
  "drawer.expected": "Expected cash",
  "drawer.variance": "Over / short",
  "drawer.open": "Start shift",
  "drawer.close": "Record count and close shift",
  "drawer.history": "Recent closed shifts",
  "drawer.late": "Review cash changes since close",
  "expenses.summary.unavailable": "Summary totals are unavailable. You can still record and view expenses saved on this device.",
  "expenses.summary.locationUnknown": "Earlier expenses have no saved branch. They remain visible below; reconnect to verify branch totals.",
  "expenses.summary.offline": "You're offline. Totals include expenses saved on this device, including recent changes. Reconnect to receive updates from other counters.",
  "expenses.summary.updating": "Totals include expenses saved on this device, including recent changes. Cloud updates are pending.",
  "reports.expenses.localEstimate": "Expense totals include saved changes on this device. Cloud updates are pending; check sync before finalising the day.",
  "reports.localEstimate": "Local estimate",
  "reports.read.checking": "Loading the complete report…",
  "reports.read.unavailable": "Report is incomplete",
  "reports.read.help": "Some saved entries or online payments could not be loaded. Check your connection and retry before using these totals.",
  "reports.read.retry": "Retry report",

  // The offline Settings screen also uses this label.
  "reports.settlement.filterOpen": "Open",

  // The report in this shop's own trade words — see `settings/shop-reports.ts`,
  // which maps each business type to the keys it uses. Only the words that
  // change by trade are here; cash, UPI, bank and expenses mean the same thing
  // in every shop and keep the shared strings.
  "reports.trade.title": "Reports for your shop type",
  "reports.trade.heading.general": "Business overview",
  "reports.trade.heading.clothing": "Fashion retail overview",
  "reports.trade.heading.footwear": "Footwear retail overview",
  "reports.trade.heading.autoParts": "Parts counter overview",
  "reports.trade.heading.electronics": "Electronics retail overview",
  "reports.trade.heading.pharmacy": "Pharmacy overview",
  "reports.trade.heading.stationery": "Stationery and books overview",
  "reports.trade.heading.furniture": "Showroom overview",
  "reports.trade.heading.cosmetics": "Beauty retail overview",
  "reports.trade.heading.restaurant": "Service overview",
  "reports.trade.heading.manufacturing": "Factory and dispatch overview",

  // Top-line money metric.
  "reports.kpi.totalSales": "Total Sales",
  "reports.kpi.totalRevenue": "Total Revenue",
  "reports.kpi.dispatchValue": "Dispatch Value",

  // What money a customer owes is called. Interpolated so the phrases around it
  // stay one string each rather than one per trade.
  "reports.kpi.outstandingCredit": "Outstanding {credit}",
  "reports.table.topCustomers": "Top Customers ({credit})",
  "reports.mobile.creditDue": "{credit} Due",

  // Sales filed under no category: the product had none, or has since left the
  // catalogue. A real category is shown in the shop's own words instead.
  "reports.category.uncategorised": "Uncategorised",

  // The category insight. The category arrives already in the reader's words.
  "reports.insight.topCategory": "{category} contributes {percent}% of total sales.",
  "reports.insight.topCategoryDetail": "Review product margins and stock depth in this category.",

  // Best-seller table, named after what the trade actually sells.
  "reports.table.topProducts": "Top Products",
  "reports.table.topStyles": "Top Styles",
  "reports.table.topModels": "Top Models",
  "reports.table.topParts": "Top Parts",
  "reports.table.topMedicines": "Top Medicines",
  "reports.table.topTitles": "Top Titles",
  "reports.table.topShades": "Top Shades",
  "reports.table.topDishes": "Top Dishes",
  "reports.table.topDispatched": "Top Items Dispatched",

  // What this trade should actually watch in the numbers above.
  "reports.trade.watch.kirana": "Read the fast movers against stock cover: a shelf that empties mid-week costs more than the stock it saved.",
  "reports.trade.watch.clothing": "Size and colour decide sell-through — a style is only selling while its middle sizes are still on the rack.",
  "reports.trade.watch.footwear": "Read a model by its size run: a broken run stops selling long before the model does.",
  "reports.trade.watch.autoParts": "Fast-moving part numbers and party credit are the two numbers this counter lives on.",
  "reports.trade.watch.electronics": "Margin per model matters more than volume here; watch high-value stock and warranty-linked returns.",
  "reports.trade.watch.pharmacy": "Compare movement against expiry: a slow medicine with a near date is a write-off, not stock.",
  "reports.trade.watch.stationery": "This trade is seasonal — compare the period with the same weeks of last year's term, not with last week.",
  "reports.trade.watch.furniture": "Quotations and advances lead the sale by weeks, so today's billing reflects last month's floor work.",
  "reports.trade.watch.cosmetics": "Shades move at very different speeds; a slow shade with a near expiry needs an offer, not a reorder.",
  "reports.trade.watch.restaurant": "Read revenue by hour: staffing and prep are decided by the peak, not by the daily total.",
  "reports.trade.watch.manufacturing": "Dispatch value against material cost is the real margin; receivables decide whether the next run can start.",
  "reports.trade.watch.other": "Read sales, collection and profit together — a strong sales line with weak collection is a cash problem.",
} as const;
