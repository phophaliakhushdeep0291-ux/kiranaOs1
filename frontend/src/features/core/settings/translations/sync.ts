// Cloud Backup (Sync Status) — the screen a shopkeeper opens when something did
// not reach the server: the fleet health card, the pending/failed queues, the
// review list, and the device/server settings block.
//
// Register rule as elsewhere: words the shop already says in English stay as
// loanwords in Devanagari ("बैकअप", "सिंक", "सर्वर", "डिवाइस", "रिट्राई"). The
// screen is read at the worst possible moment — a bill did not sync — so the
// Hindi half favours plain reassurance ("आपका डेटा इस डिवाइस पर सुरक्षित है")
// over literal translations of "operation", "queue" and "conflict".
//
// Singular/plural is two keys, never one string with a suffix: Hindi does not
// pluralise by adding "s", so `${n} change${n === 1 ? "" : "s"}` is untranslatable.
export const syncEn = {
  "sync.local.setupNeeded": "Offline setup needed",
  "sync.conflict.notFound": "Conflict not found",
  "sync.local.reviewNeeded": "Review needed",
  "sync.local.checking": "Checking local data",
  "sync.local.unavailable": "Cannot verify local data",
  "sync.local.unavailableBody": "The local database could not be read. Sync status and totals are unverified. Retry or open Recovery Mode before continuing.",
  "sync.local.retry": "Retry local check",
  "sync.local.recovery": "Open Recovery Mode",
  // ── Page header ──
  "sync.title": "Sync Status",
  "sync.action.retryFailed": "Retry failed",
  "sync.action.forceSync": "Force sync",

  // ── Hero line under the title ──
  "sync.hero.internetOffline": "Internet offline, billing still works",
  "sync.hero.backendOffline": "Backend offline, billing still works locally",
  "sync.hero.failed": "Sync failed, retry needed",
  "sync.hero.conflict": "Backup needs retry or review",
  "sync.hero.pending": "{count} changes pending cloud backup",
  "sync.hero.neverBackedUp": "Data safe locally, cloud backup not done yet",
  "sync.hero.ok": "Data safe locally and backed up",

  // ── Status badge ──
  "sync.badge.failed": "{count} failed cloud backup",
  "sync.badge.pending": "{count} pending cloud backup",

  // The top-of-app banner. Three states, because a queue that is emptying is not
  // a fault: loading the starter catalogue queues hundreds of rows at once, and
  // wearing the warning colour through all of it made a healthy first run look
  // broken.
  // One rejected bill leaves one review item, and that is the number the
  // banner most often carries — the queue counts stopped double-reporting a
  // single refusal, so the singular is now reachable rather than theoretical.
  "sync.banner.reviewTitle.one": "1 change needs review",
  "sync.banner.reviewTitle": "{count} changes need review",
  "sync.banner.reviewBody": "Your data is safe on this device. Retry, or open Sync Status to review.",
  "sync.banner.backingUpTitle.one": "Backing up 1 change...",
  "sync.banner.backingUpTitle": "Backing up {count} changes...",
  "sync.banner.backingUpBody": "Saving to the cloud. You can keep working.",
  "sync.banner.waitingTitle.one": "1 change waiting to back up",
  "sync.banner.waitingTitle": "{count} changes waiting to back up",
  "sync.banner.waitingBody": "Will retry automatically when the connection is healthy.",
  // A fourth face, for the one case the other three get wrong.
  //
  // When the subscription has lapsed the engine does not fail to sync — it never
  // tries. The cycle returns an empty result, so the queue looks exactly like an
  // offline wait, and the banner said "will retry automatically when the
  // connection is healthy" over a connection that was already healthy. A shop
  // read that as "my bills are queued and safe", pressed Retry, watched the
  // count stay at 1, and had no reason to think anything was wrong. Nothing
  // retries until the plan is paid, so the banner has to say that and offer the
  // only button that changes it.
  "sync.banner.blockedTitle.one": "1 change is saved on this device only",
  "sync.banner.blockedTitle": "{count} changes are saved on this device only",
  "sync.banner.blockedBody": "Cloud backup is paused until you renew. Billing keeps working.",
  "sync.banner.retry": "Retry now",
  "sync.banner.retrying": "Retrying...",
  "sync.banner.view": "View",
  "sync.banner.retryFailedTitle": "Retry failed",
  "sync.banner.retryFailedBody": "Please check your connection and try again.",
  "sync.badge.offline": "Offline",

  // ── Top alerts ──
  "sync.alert.neverBackedUp.title": "Local data has never been backed up",
  "sync.alert.neverBackedUp.body": "Data safe locally. Connect internet and press Force sync to create the first cloud backup.",
  "sync.alert.internetOffline.title": "Internet offline, billing still works",
  "sync.alert.internetOffline.body": "You can keep making bills. Changes will stay on this device until internet returns.",
  "sync.alert.backendOffline.title": "Backend offline, billing still works locally",
  "sync.alert.backendOffline.body": "Your internet is available, but the Artha backend is not reachable at {url}. Start backend, then press Force sync.",
  "sync.alert.failed.title": "Backup did not finish",
  "sync.alert.failed.online": "Your local data is safe. Open the item below to see what the server refused — most of these need the record corrected and saved again, not another retry.",
  "sync.alert.failed.offline": "Your local data is safe. This backs up on its own once internet and the backend are working.",

  // ── "Needs attention" summary card ──
  "sync.attention.title": "Needs attention",
  "sync.attention.body": "Local changes are safe on this device. Retry backup when ready.",
  "sync.attention.reviewBadge": "review needed x {count}",
  "sync.attention.retry": "Retry",
  "sync.attention.openRecord": "Open record",
  "sync.attention.ignore": "Ignore",

  // ── Stat cards ──
  "sync.stat.internet": "Internet",
  "sync.stat.backend": "Backend",
  "sync.stat.lastBackup": "Last backup",
  "sync.stat.pending": "Pending",
  "sync.stat.retryReview": "Retry / review",
  "sync.stat.online": "Online",
  "sync.stat.offline": "Offline",
  "sync.stat.internetAvailable": "Internet available.",
  "sync.stat.billingStillWorks": "Billing still works locally.",
  "sync.stat.backupCanRun": "Cloud backup can run.",
  "sync.stat.backupPaused": "Cloud backup paused; local billing works.",
  "sync.stat.lastBackupYes": "Last successful cloud backup.",
  "sync.stat.lastBackupNo": "No successful backup found.",
  "sync.stat.pendingOne": "1 change pending cloud backup.",
  "sync.stat.pendingMany": "{count} changes pending cloud backup.",
  "sync.stat.retryReviewHint": "Retry failed backup items. Review only if it remains blocked.",

  // ── Device sync health (fleet) ──
  "sync.fleet.title": "Device sync health",
  "sync.fleet.subtitle": "Server-confirmed progress for every active terminal in this shop.",
  "sync.fleet.summaryCurrent": "{count} current",
  "sync.fleet.summaryAttention": "{count} need attention",
  "sync.fleet.healthy": "Fleet healthy",
  "sync.fleet.state.current": "Current",
  "sync.fleet.state.behind": "Catching up",
  "sync.fleet.state.stale": "Needs attention",
  "sync.fleet.state.neverAcknowledged": "Not initialized",
  "sync.fleet.lag": "Sequence lag",
  "sync.fleet.presence": "Presence",
  "sync.fleet.online": "Online",
  "sync.fleet.offline": "Offline",
  "sync.fleet.applied": "Applied {time}",
  "sync.fleet.noCursor": "No applied cursor yet",
  "sync.fleet.thisDevice": "This device",
  "sync.fleet.footnote": "A terminal becomes current only after it applies data locally and acknowledges sequence {seq}.",

  // ── Pending / failed operation lists ──
  "sync.ops.pendingTitle": "Pending operations",
  "sync.ops.pendingEmpty": "No pending changes. Cloud backup queue is clear.",
  "sync.ops.failedTitle": "Failed operations",
  "sync.ops.failedEmpty": "No failed changes right now.",
  "sync.ops.listedOne": "1 change listed here.",
  "sync.ops.listedMany": "{count} changes listed here.",
  "sync.ops.waiting": "Waiting for cloud backup.",
  "sync.ops.retryThis": "Retry this",
  "sync.ops.open": "Open",
  "sync.ops.ignore": "Ignore",
  "sync.ops.entity": "Entity:",
  "sync.ops.operation": "Operation:",
  "sync.ops.item": "Item:",
  "sync.ops.amount": "Amount:",
  "sync.ops.retries": "Retries:",
  "sync.ops.created": "Created:",
  "sync.ops.reason": "Reason:",
  "sync.ops.technical": "Show technical details",

  // ── Why one change failed ──
  "sync.failure.generic": "Cloud backup could not finish. Retry is needed.",
  "sync.failure.offline": "Internet is offline. This change will retry when internet returns.",
  "sync.failure.reversalRejected": "Wrong owner PIN. The payment still counts. To reverse it, open the customer’s account and enter the correct PIN.",
  "sync.failure.retryNeeded": "Cloud backup failed for this change. Retry is needed.",
  "sync.time.never": "No cloud backup yet",
  "sync.time.unavailable": "Backup time unavailable",

  // ── Reasons shown in place of a raw server error ──
  "sync.reason.fallback": "Something went wrong while backing this up. Please try sync again.",
  "sync.reason.purchase": "Purchase backup needs one more retry. Your purchase is safe on this device.",
  "sync.reason.ledger": "Udhar backup needs one more retry. Your local ledger is safe on this device.",
  "sync.reason.payment": "Payment backup needs one more retry. Your local payment is safe on this device.",
  "sync.reason.paymentExceedsDue": "This payment exceeds the amount still due. Review the account and payments recorded on other counters.",
  "sync.reason.changedElsewhere": "This record changed on another device before backup finished. Review it when you are free.",
  "sync.reason.waitingForce": "Waiting for cloud backup. Press Force sync when backend is online.",
  "sync.reason.noDetail": "No detailed reason received from backend yet.",

  // ── Review (conflict) list ──
  "sync.conflict.title": "Backup review",
  "sync.conflict.empty": "No cloud backup item needs review.",
  "sync.conflict.some": "These items are safe locally and need a retry or quick review.",
  "sync.conflict.emptyBox": "No review items. Data is clean for backup.",
  "sync.conflict.needsAttention": "Backup needs attention",
  "sync.conflict.retryReview": "Retry / review",
  "sync.conflict.open": "Open",
  "sync.conflict.keepLocal": "Keep local",
  "sync.conflict.keepCloud": "Keep cloud",
  "sync.conflict.decideLater": "Decide later",
  "sync.conflict.clear": "Clear from review",
  "sync.conflict.useReversal": "Use reversal / correction workflow",
  "sync.conflict.correctionRequired": "Correction required",
  "sync.conflict.safeSuffix": "You can keep billing; local data has not been deleted.",
  "sync.conflict.immutable": "Financial and stock history is immutable. Open the record and use its reversal, return, or correction action instead of overwriting either version.",
  "sync.conflict.field": "Field",
  "sync.conflict.thisDevice": "This device",
  "sync.conflict.cloud": "Cloud",
  "sync.conflict.technical": "Show technical details",

  // ── Device and cloud settings ──
  "sync.settings.title": "Device and cloud settings",
  "sync.settings.subtitle": "Useful for checking which shop device is backing up data.",
  "sync.settings.deviceId": "Device ID",
  "sync.settings.serverUrl": "Server URL",
  "sync.settings.edit": "Edit",
  "sync.settings.save": "Save",
  "sync.settings.cancel": "Cancel",
  "sync.settings.subscription": "Subscription sync",
  "sync.settings.subscriptionNotAllowed": "Sync not allowed",
  "sync.settings.subscriptionAllowed": "Sync allowed",
  "sync.settings.subscriptionChecking": "Checking",
  "sync.settings.serverDetails": "Show server status details",
  "sync.loading": "Checking sync status...",

  // ── Toasts ──
  "sync.toast.serverUrlSaved": "Server URL saved",
  "sync.toast.serverUrlSavedBody": "Reload the page for changes to take full effect.",
  "sync.toast.internetOffline": "Internet offline",
  "sync.toast.internetOfflineForce": "Billing still works. Cloud backup will start when internet returns.",
  "sync.toast.internetOfflineRetryOne": "This failed change will retry when internet returns.",
  "sync.toast.internetOfflineRetryAll": "Failed changes will retry after internet returns.",
  "sync.toast.backendOffline": "Backend offline",
  "sync.toast.backendOfflineForce": "Billing still works locally. Start backend server, then press Force sync.",
  "sync.toast.backendOfflineRetryOne": "Start backend server, then retry this change.",
  "sync.toast.backendOfflineRetryAll": "Start backend server, then retry failed cloud backup.",
  "sync.toast.syncChecked": "Sync checked",
  "sync.toast.syncResult": "{pushed} backed up, {failed} still need retry.",
  "sync.toast.syncCycleResult": "{pushed} backed up, {pulled} downloaded, {failed} failed.",
  "sync.toast.syncFailed": "Sync failed",
  "sync.toast.syncFailedBody": "Could not complete cloud backup. Your data is still safe locally.",
  "sync.toast.retryChecked": "Retry checked",
  "sync.toast.retryResult": "{pushed} backed up, {failed} still failed.",
  "sync.toast.retryStarted": "Retry started",
  "sync.toast.retryFailed": "Retry failed",
  "sync.toast.retryFailedOneBody": "Could not retry this change. Your local data was not removed.",
  "sync.toast.retryFailedAllBody": "Could not retry cloud backup. Your local data was not removed.",
  "sync.toast.recoveryCompleted": "Bill backed up",
  "sync.toast.recoveryNotCompleted": "Bill backup still needs review",
  "sync.toast.recoveryNotCompletedBody": "Recovered {recovered} of {requested}. Server reason: {code}. Your paid bill remains safe on this device.",
  "sync.toast.noBlocked": "No blocked changes",
  "sync.toast.noBlockedBody": "There is nothing to retry right now.",
  "sync.toast.ignored": "Queue item ignored",
  "sync.toast.ignoredBody": "The local business record was kept; only the stale backup queue item was removed.",
  "sync.toast.ignoreFailed": "Could not ignore queue item",
  "sync.toast.ignoreFailedBody": "Please retry after the local database is available.",
  "sync.toast.connectionRequired": "Server connection required",
  "sync.toast.connectionRequiredBody": "Reconnect before recording this owner decision so every device receives the same result.",
  "sync.toast.alreadyReviewed": "Already reviewed",
  "sync.toast.alreadyReviewedBody": "Another device recorded a decision for this record. Nothing more is needed here.",
  "sync.toast.conflictFailed": "Could not update conflict",
  "sync.conflictError.notRecorded": "The decision was not recorded on this device. Please try again.",
  "sync.conflictError.compensating": "Money records cannot be overwritten from here. Use the record's own reversal or correction entry.",
  "sync.conflictError.versionMismatch": "This review changed on another device while you were deciding. Refresh and choose again.",
  "sync.conflictError.snapshotMissing": "The selected version is incomplete, so it cannot be restored. Open the record and set it by hand.",
  "sync.conflictError.notOnServer": "This review is no longer on the server. Refresh to see the current list.",
  "sync.conflictError.serverMessage": "{message} Refresh in case another device resolved it first.",
  "sync.conflictError.serverGeneric": "The server decision was not recorded. Refresh in case another device resolved it first.",
  "sync.toast.keptLocal": "Local version selected",
  "sync.toast.keptCloud": "Cloud version selected",
  "sync.toast.markedResolved": "Review marked resolved",
  "sync.toast.postponed": "Decision postponed",
  "sync.toast.postponedBody": "The conflict remains available for later review.",
  "sync.toast.decisionRecorded": "The owner decision was recorded for all devices.",

  // -- What the queued change was. Unknown types fall back to the humanised
  // event name, so a new sync event never renders as a raw key. --
  "sync.op.CREATE_CUSTOMER": "Add customer",
  "sync.op.UPDATE_CUSTOMER": "Update customer",
  "sync.op.DELETE_CUSTOMER_PENDING": "Delete customer",
  "sync.op.CREATE_PRODUCT": "Add product",
  "sync.op.UPDATE_PRODUCT": "Update product",
  "sync.op.BIND_PRODUCT_BARCODE": "Link barcode",
  "sync.op.DELETE_PRODUCT_PENDING": "Delete product",
  "sync.op.CREATE_BILL": "Create bill",
  "sync.op.CREATE_SALE_RETURN": "Sale return",
  "sync.op.CREATE_EXCHANGE": "Exchange",
  "sync.op.CANCEL_BILL_PENDING": "Cancel bill",
  "sync.op.SOFT_DELETE_BILL_PENDING": "Delete bill",
  "sync.op.RESTORE_BILL_PENDING": "Restore bill",
  "sync.op.RECORD_PAYMENT": "Record payment",
  "sync.op.REVERSE_PAYMENT": "Reverse payment",
  "sync.op.CREATE_LEDGER_ADJUSTMENT": "Udhar adjustment",
  "sync.op.STOCK_PURCHASE": "Stock purchase",
  "sync.op.STOCK_PURCHASE_BATCH": "Stock purchase (batch)",
  "sync.op.STOCK_SALE": "Stock sale",
  "sync.op.STOCK_DAMAGE": "Stock damage",
  "sync.op.STOCK_CORRECTION": "Stock correction",
  "sync.op.UPDATE_PURCHASE_BILL": "Update purchase bill",
  "sync.op.DELETE_PURCHASE_BILL": "Delete purchase bill",
  "sync.op.RECORD_SUPPLIER_PAYMENT": "Supplier payment",
  "sync.op.REVERSE_SUPPLIER_PAYMENT": "Reverse supplier payment",
  "sync.op.CREATE_SUPPLIER": "Add supplier",
  "sync.op.UPDATE_SUPPLIER": "Update supplier",
  "sync.op.DELETE_SUPPLIER_PENDING": "Delete supplier",
  "sync.op.UPDATE_SETTINGS": "Update settings",
  "sync.op.STAFF_ACTION": "Staff action",
  "sync.op.SUBSCRIPTION_REFRESH": "Subscription refresh",
  "sync.op.DEVICE_ADD_PENDING": "Add device",
  "sync.op.DEVICE_REMOVE_PENDING": "Remove device",
  "sync.op.AUDIT_LOG_APPEND": "Audit log entry",
  "sync.op.RESTORE_CUSTOMER_PENDING": "Restore customer",
  "sync.op.RESTORE_PRODUCT_PENDING": "Restore product",
  "sync.op.RESTORE_SUPPLIER_PENDING": "Restore supplier",
  "sync.op.CREATE_EXPENSE": "Add expense",
  "sync.op.UPDATE_EXPENSE": "Update expense",
  "sync.op.DELETE_EXPENSE": "Delete expense",
};
