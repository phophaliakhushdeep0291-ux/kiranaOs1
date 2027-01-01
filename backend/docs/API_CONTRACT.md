# KiranaOS Backend API Contract v1

This document is the frontend/backend contract for the production-hardening phase. The machine-readable version is in:

```text
contracts/api-contract.v1.json
```

## Mandatory frontend rules

### Authentication

Protected APIs require:

```http
Authorization: Bearer <accessToken>
Content-Type: application/json
```

The access token contains the user and shop context, but the backend refreshes the user role from the database on protected requests. The frontend must not cache role decisions forever. Always update local permission state from `/api/auth/me` or login/refresh responses.

### Device header

Most paid shop APIs require an activated device:

```http
x-device-id: <activatedDeviceId>
```

Do not send protected shop requests without this header. The backend can return:

```text
DEVICE_REQUIRED
DEVICE_NOT_FOUND
DEVICE_REMOVED
DEVICE_BLOCKED
DEVICE_NOT_ACTIVE
```

The activation flow is:

```text
1. POST /api/auth/login
2. POST /api/devices/activate
3. Store returned deviceId locally
4. Send x-device-id on protected APIs
5. GET /api/devices/license when offline license is needed
```

### owner PIN

Risky/destructive actions may require:

```http
x-owner-pin: <4-digit PIN>
```

The PIN can also be sent in `body.ownerPin`, but headers are preferred for frontend consistency. Do not store the PIN permanently.

### Tenant scope

The frontend must not send `shopId` in normal request bodies. Tenant context comes from the authenticated token. In particular, never send `shopId` to payment/subscription activation APIs.

### Money and quantity precision

Money fields must be finite numbers with max two decimal places. Paise fields must be integers. Do not send `NaN`, `Infinity`, scientific notation from UI input, or hidden high-precision values such as `10.999`.

### Sync pull pagination

New frontend clients use the monotonic server sequence protocol. Start with
`GET /api/sync/pull?afterSeq=0&limit=500`, persist `nextServerSeq` before
refreshing the UI, and send that value as the next `afterSeq`.

Server response contains:

```json
{
  "sync": {
    "protocol": "server_sequence_v2",
    "nextServerSeq": "1842",
    "serverVersion": "1901",
    "hasMore": true
  }
}
```

Sequence values are decimal strings because PostgreSQL uses a 64-bit sequence.
The server emits durable tombstones for hard deletes. Legacy clients that omit
`afterSeq` continue to receive `(updatedAt, id)` `entityCursors` during rollout;
new clients must not mix those cursors with `server_sequence_v2`.

After a page has been fully merged (or each conflict has been durably recorded)
and the local cursor has been committed, the client sends:

```text
POST /api/sync/ack       # { "server_seq": "<decimal sequence>" }
GET  /api/sync/devices   # owner/admin fleet lag and freshness view
```

Acknowledgements are device-scoped, monotonic, and cannot claim a sequence that
the shop server has not issued. The fleet response reports every active device's
applied sequence, lag, last acknowledgement, presence, and attention state.

### Durable sync conflict ledger

```text
POST /api/sync/conflicts/report   # idempotent client conflict report
GET  /api/sync/conflicts          # owner/admin cross-device review list
POST /api/sync/resolve-conflict   # optimistic owner/admin decision + audit
```

Conflict snapshots are server-redacted, bounded, tenant-scoped, and never
available to cashier roles. Resolution should send `expected_version` from the
list response so another device cannot silently overwrite the first decision.


### Sync push local ID mapping

Offline-first frontend code may create products, customers, and bills before the backend has assigned server IDs. For those cases, sync push supports local IDs and returns mappings.

Rules:

```text
1. CREATE_PRODUCT may send payload.localProductId or product.localId.
2. CREATE_CUSTOMER may send payload.localCustomerId or customer.localId.
3. CREATE_BILL may send payload.localBillId or bill.localId.
4. Bill items may send localProductId/productLocalId when the product was created offline.
5. Credit bills/udhar bills may send localCustomerId when the customer was created offline.
6. The response includes idMappings.products/customers/bills. Store these in IndexedDB immediately.
7. If a dependency is not synced yet, handle SYNC_DEPENDENCY_PENDING as retryable.
8. If the same event is already processing, handle SYNC_EVENT_IN_PROGRESS as retryable and do not create a new event ID.
9. Never reuse an event ID for other content. The answer is a conflict, SYNC_EVENT_CONTENT_CHANGED, which is not retryable and saves nothing.
```

## Critical endpoint groups

### Public/auth bootstrap

```text
GET  /api/health
GET  /health/ready
GET  /api/plans
GET  /api/subscription/plans
POST /api/auth/register
POST /api/auth/login
POST /api/auth/refresh
POST /api/auth/logout
```

### Authenticated but device not required

These are needed before device activation or for payment/subscription bootstrap:

```text
GET    /api/auth/me
POST   /api/auth/pin/set
POST   /api/auth/pin/verify
GET    /api/auth/pin/check
GET    /api/auth/staff
POST   /api/auth/staff
PATCH  /api/auth/staff/:id/role
DELETE /api/auth/staff/:id
POST   /api/auth/change-password
GET    /api/devices
POST   /api/devices/activate
POST   /api/devices/heartbeat
GET    /api/subscription/current
POST   /api/subscription/checkout
POST   /api/subscription/verify-payment
```

### Authenticated and device-required shop APIs

These require both `Authorization` and `x-device-id`:

```text
/api/shops
/api/products
/api/customers
/api/bills
/api/inventory
/api/udhar
/api/suppliers
/api/reports
/api/sync
/api/jobs
/api/reminders
/api/ai
```

### WhatsApp reminder truth

GET /api/reminders/status reports providerSendConfigured, webhookConfigured,
providerConfigured, queueEnabled, workerHealthy, operational, and a bounded
status code. The settings UI must not show the delivery pipeline as operational
unless the provider API, signed callback, queue, and worker are ready.
Templates and delivery history come from /api/reminders/templates and
/api/reminders/logs; preview text is never inserted into delivery history.
POST /api/reminders/send creates an auditable attempt and returns queued,
skipped, or failed truthfully. Provider API success is `accepted`; `sent`,
`delivered`, and `read` require a verified callback at
POST /api/reminders/webhooks/:provider. The Meta GET route is subscription
verification only and both callback routes are provider-authenticated, not
user-session authenticated.

### Grounded AI command parsing

POST /api/ai/parse-command requires Authorization, x-device-id, and an active
shop context. The provider receives bounded, sanitized context and only
transcript-relevant candidates from that shop's product catalogue. Provider
JSON is validated against a strict command schema and then independently
checked for transcript evidence.

Clients must treat data.permissionAllowed=false, data.safety.schemaValid=false,
or data.safety.requiresManualFallback=true as a blocked AI suggestion and use
the deterministic local/manual workflow. The AI endpoint only parses: it never
creates or changes bills, products, customers, payments, stock, or reports.
Confirmation and owner-PIN requirements remain deterministic application
controls. Safety reason codes contain no model reasoning or raw hidden prompt.

### AI audio transcription

`POST /api/ai/transcribe` requires `Authorization`, `x-device-id`, and an active
shop context. It accepts a multipart `audio` or `file` field, a raw supported
audio body, or the documented base64 JSON fallback, up to 25 MB. A successful
response includes `data.transcript`, `data.model`, and `data.provider`.

The server streams the isolated temporary file to the configured Groq or
OpenAI transcription provider and removes it after both successful and failed
requests. The endpoint does not log audio bytes or transcript text.

### Atomic coupon redemption

`POST /api/bills/confirm` accepts a previously checked `offerId`, `offerCode`,
and `offerDiscount`, but never trusts those values. Inside the bill transaction,
the server reloads the tenant offer, verifies its code, live dates, minimum bill,
usage limit, and recomputed discount, then conditionally claims one redemption.
The bill and offer totals commit or roll back together. Cancelling or restoring
that bill reverses or reapplies the offer counters in the same lifecycle
transaction. Standalone client-trusted redemption is rejected.

### Encrypted shop backup artifacts

```text
GET  /api/jobs/backups
POST /api/jobs/backups                 # owner PIN required
GET  /api/jobs/backups/:id/download    # owner PIN required
```

Backup creation captures one transactionally consistent, tenant-scoped logical
snapshot. It is gzip-compressed, encrypted with AES-256-GCM, checksummed with
SHA-256, stored under a server-generated key, and retained for the configured
period. Password/PIN hashes, sessions, device fingerprints, integration-key
hashes, and webhook secrets are intentionally excluded. API responses never
expose the object-storage key. Production creation requires the Redis worker,
non-local object storage, and a base64-encoded 32-byte
`BACKUP_ENCRYPTION_KEY`.

### Razorpay webhook

```text
POST /api/payment-provider/razorpay/webhook
```

This route uses raw request body signature verification. Do not place JSON parser middleware before this route.


### Payment provider operations

`POST /api/payment-provider/razorpay/webhook` is public to Razorpay only and must use raw-body signature verification.

Payment provider admin operations require `Authorization` + `x-device-id` and owner/admin role:

```text
GET /api/payment-provider/events
POST /api/payment-provider/events/:id/retry
POST /api/payment-provider/manual/activate
```

Manual activation stays disabled by default and should not be exposed to normal tenants in production.

Cashier retail-payment operations require `Authorization` and `x-device-id`:

```text
GET  /api/payment-provider/retail/readiness
POST /api/payment-provider/retail/intents
GET  /api/payment-provider/retail/intents/:id/status
GET  /api/payment-provider/retail/intents/:id/qr-bitmap
GET  /api/payment-provider/terminal/readiness
POST /api/payment-provider/terminal/charges
GET  /api/payment-provider/terminal/charges/:id/status
POST /api/payment-provider/terminal/charges/:id/cancel
POST /api/payment-provider/retail/intents/:id/cancel
POST /api/payment-provider/retail/intents/:id/verify
```

Dynamic QR is separately gated by `RAZORPAY_DYNAMIC_QR_ENABLED` because Razorpay enables QR Codes on demand. A dynamic intent creates a provider `single_use`, fixed-amount UPI QR bound to the authenticated tenant, active branch, integer-paise amount, and provider expiry. QR creation is not payment confirmation. The status route confirms only one captured UPI payment after revalidating QR identity, tenant, branch, amount, and currency; multiple captured rows fail closed. The signed `qr_code.credited` webhook applies the same deterministic validation. A confirmed intent can be consumed by one bill only and cannot be cancelled from checkout. Provider fixture tests are not live-account certification.

### Three-way purchase reconciliation

Purchase receipts expose deterministic PO-rate, goods-received, and supplier-invoice totals. Goods may be received before the invoice arrives, but that GRN remains explicitly `invoice_pending`; the server never invents invoice evidence or labels an unmatched receipt as complete.

```text
POST /api/purchase-orders/:id/receipts/:receiptId/reconcile
```

This endpoint requires `Authorization`, `x-device-id`, owner/admin role, branch purchase access, the `purchase_entry` feature, and owner PIN. Exact matches become `matched`. Any PO-rate or invoice-total difference requires a written `varianceReason` and is stored as `approved_variance` with the approving user and timestamp. Reconciliation updates invoice evidence only: it never changes stock, supplier payments, purchase history, or the original GRN. The response includes the independently auditable inputs and variances, and the action produces both an audit log and an integration event.

Receive idempotency compares stock/payment-affecting inputs only. Attaching an invoice later therefore cannot make a safe replay of the original GRN add stock again or fail merely because reconciliation metadata changed.

### Accounting integrity control

```text
GET /api/accounting/control?from=<ISO timestamp>&to=<ISO timestamp>
```

This shop-wide endpoint requires `Authorization`, `x-device-id`, and owner role. It projects append-only `FinancialLedger` rows through fixed account mappings with integer-paise arithmetic. A source group is `balanced` only when total debit equals total credit, every row is mapped, and the group has at least one accounting line. Supplier-payment rows expand into payable and tender legs; gift-card redemption and waived checkout amounts are explicit debit legs.

Clients must display `coverage`, `exceptions`, `unmapped`, `calculationVersion`, `scope`, and `limitations` with the trial balance. They must never auto-balance an unknown event, hide a historical difference, substitute an offline estimate, or call this a statutory-complete set of books. Version `accounting-control-v2` adds gross-cost inventory/payable/tender legs for purchase receipts, exact purchase-return/cancellation legs, paid or accrued operating-expense lifecycles, and aggregate GST-output reclassification while preserving gross-sales KPIs. It does not infer GST input credit from source records that lack immutable tax evidence. Historical purchases/expenses before v2, sales COGS, non-purchase stock valuation, component GST journal accounts, live bank/provider feeds, TDS, TCS, and statutory statements remain explicit limitations. Imported CSV statement matching is covered separately by bank-reconciliation-v1 below.

### Bank and UPI statement reconciliation

```text
GET  /api/accounting/bank-statements
POST /api/accounting/bank-statements/import                 # owner PIN
GET  /api/accounting/bank-reconciliation
POST /api/accounting/bank-transactions/:id/match            # owner PIN
POST /api/accounting/bank-transactions/:id/unmatch          # owner PIN
POST /api/accounting/bank-transactions/:id/ignore           # owner PIN
POST /api/accounting/bank-transactions/:id/restore          # owner PIN
```

All seven endpoints require `Authorization`, `x-device-id`, owner role, shop
context, and the `csv_import_export` plan feature. Every mutation additionally
requires owner PIN. The import accepts CSV evidence only; it is not a live bank
or payment-provider connection. The complete file is parsed before any write,
dates must be unambiguous, money is converted directly to integer paise, and
SHA-256 file/transaction fingerprints make exact retries observable and prevent
silent duplicate rows. One malformed row rejects the whole import.

`GET /api/accounting/bank-reconciliation` returns version
`bank-reconciliation-v1`, shop-wide integer-paise totals, active allocations,
exact candidate evidence, allocation options, pagination, `candidateCoverage`, and
visible limitations. Exact suggestions require the same account direction, an amount
equal to the remaining statement value, and a deterministic ±3-calendar-day
window. Manual allocation options are bounded to ±30 calendar days; selecting an
outside-suggestion-window row requires a note. A reference
match may rank evidence but never relaxes amount or direction. Equal top scores
are explicitly `ambiguous`. The engine always returns `autoMatch: false`; only an
owner-confirmed POST creates an allocation.

One statement row can explicitly allocate several whole ledger impacts whose
sum does not exceed its amount. A ledger impact can belong to only one active
statement match and cannot be split across statement rows in v1. Partial,
multi-row, or outside-window matching requires a note. Optimistic state checks
and unique active keys reject concurrent reuse. Unmatch reverses allocation
records rather than deleting them; ignore and restore also produce append-only
reconciliation events plus the central tenant audit log. Encrypted tenant
backups include imports, transactions, allocations, and events.

Clients must show that this is CSV/manual reconciliation, never label a
suggestion as confirmed, never infer missing historical ledger events, and never
hide ambiguity, remaining amounts, candidate-scan truncation, or coverage
limitations.

## Multi-registration stores and transfer compliance

```text
GET   /api/stores
POST  /api/stores                                      # owner/admin, multi_store
PATCH /api/stores/:id                                  # owner/admin, multi_store
GET   /api/stores/:id/inventory
GET   /api/stores/transfers                            # multi_store
POST  /api/stores/transfers                            # owner/admin + owner PIN
POST  /api/stores/transfers/:id/compliance-review      # owner/admin + owner PIN
```

Each active location has an explicit tax-registration identity. Omitted GSTIN on
creation may inherit the shop registration; explicit `null` means unregistered
and must never silently inherit. GSTIN structure, state code, and checksum are
validated locally. The API always says that GST portal status is not verified.
Editing a location never rewrites immutable seller identity already frozen on a
bill.

Stock transfers are classified from the source and destination registration
snapshots. Same-registration movement receives a transactional financial-year
delivery-challan number. Movement between distinct registrations requires a tax
invoice reference, declared taxable line values, and valid HSN evidence for
taxable products. Stock and transfer evidence commit atomically; duplicate
document numbers roll the entire movement back.

A registered consignment over the configured threshold is created with
`eWayReviewStatus=pending`. Review resolution is an optimistic conditional
update and requires both location capabilities, owner/admin role, the
`multi_store` feature, and owner PIN. It accepts exactly one of:

- `external_reference_recorded`: a unique 12-digit external e-way bill number,
  date, and reason; or
- `not_required_after_review`: a retained reason without an e-way bill number.

The transfer retains reviewer, timestamp, decision, reason, and any external
reference, plus a central audit record. An external reference is reported as
`external_reference_recorded_not_verified`: KiranaOS does not claim it verified
the portal or performed legal submission.

```text
GET /api/compliance/readiness
GET /api/compliance/gst-register?sellerGstin=<GSTIN>
GET /api/compliance/gstr1-working?sellerGstin=<GSTIN>
GET /api/compliance/gstr3b-working?sellerGstin=<GSTIN>
```

Readiness reports undocumented legacy transfers separately from pending e-way
applicability reviews. GST invoice registers use immutable bill seller
snapshots. GSTR working papers fail closed when the selected data contains more
than one seller GSTIN; one explicit registration must be selected. These are
accountant-review working papers, never a claim that a statutory return was
filed. Legal submission remains unavailable unless a configured certified
provider explicitly reports legal-submission readiness.
## Restaurant marketplace setup (not live ingestion)

- `GET /api/integrations/restaurant-marketplaces`: owner-only setup status and active branch list. Both providers currently return unimplemented; live orders and the restaurant inbox remain disabled.
- `PUT /api/integrations/restaurant-marketplaces/:provider`: owner PIN required. Accepts only `locationId`, `externalOutletId` and `environment` (`sandbox` or `live`). Saves pending, disabled details; does not submit an application or activate orders.
- `POST /api/integrations/restaurant-marketplaces/connections/:id/verify`: owner PIN required; returns `503 MARKETPLACE_ADAPTER_REQUIRED` until the official provider adapter exists. Outlet proof is shop/branch/environment specific.

All three require authentication and an activated device. No public provider webhook or command route is mounted. See [activation requirements](../../docs/deploy/restaurant-marketplaces.md) before implementing or enabling one.

## Frontend release gate

Before a frontend build is considered compatible with this backend, verify:

```text
1. Login works.
2. Device activation stores deviceId.
3. Protected APIs include x-device-id.
4. Blocked/removed device error is handled.
5. Subscription expired/payment required errors are handled.
6. Owner PIN modal is used for destructive/sensitive actions.
7. Offline outbox push uses batch size limits.
8. Sync pull persists nextServerSeq and resumes with afterSeq.
9. Sync push stores returned idMappings for offline-created products/customers/bills.
10. Money inputs are capped to 2 decimal places before sending.
11. Payment verification never sends shopId in body.
12. Owner/admin Sync Status merges the server conflict ledger and records resolutions online.
```

## Phase 48 financial correction endpoints
- `POST /api/customers/:id/udhar-payment/:ledgerId/reverse` — reverse a wrongly-entered udhar payment. Requires auth, active device, record-payment feature, and owner PIN. Reversal must create a new linked ledger entry instead of deleting history.
