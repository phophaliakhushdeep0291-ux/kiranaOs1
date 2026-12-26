# KiranaOS — how it fits together

The map a second engineer needs on day one: the shape of the system, the four
models that explain most of the code, and the traps that have actually cost time.

Topic documents live in `docs/`; process documents (`RELEASE_GATE.md`,
`PRODUCTION_CHECKLIST.md`, `BUG_BACKLOG.md`) are at the root. This file is the
thing that was missing — the entry point that says where to start looking.

## The shape

| Piece | Stack | What it is |
|---|---|---|
| `frontend/` | React 18, Vite 6, wouter, Dexie, react-query, Tailwind 4 | The till. Offline-first PWA for core counter workflows; provider and selected management operations require connectivity. |
| `backend/` | Express 4, Prisma 5, BullMQ, zod | Multi-tenant API. SQLite locally (`backend/prisma/dev.db`), Postgres in production. |
| `hardware-bridge/` | dependency-free Node, Windows service | Printer and drawer access. Binds `127.0.0.1` only, per-device bearer token, signed installer. |
| `catalog/` | CSV | Source for the 560-item starter catalogue a new shop can load in one click. |

Roughly 38 backend modules, 44 frontend core feature areas, 12 vertical packs,
133 Prisma models. All of the backend modules are **generic** — there is no
per-vertical backend module; trade features live inside `products`, `inventory`,
`orders` and friends.

## The four models that explain most of the code

Understand these and the rest reads easily. Get them wrong and you will write a
bug that passes every test.

### 1. Offline-first is the default, not a fallback

A write goes to IndexedDB **first**, then to an outbox, then to the server. The
UI reports success on the local write. The server can still refuse it later.

```
user action → local-actions.ts → IndexedDB (products, bills, …) 
                               → sync_outbox row
                               → push → server accepts … or CONFLICTs
```

React Query mutation hooks wrapping these local actions must set
`networkMode: "always"`. Query defaults do not apply to mutations: leaving the
mutation default pauses the entire local write while offline, before IndexedDB
or the outbox can run. Keep network-only operations on their existing policy.

Two consequences worth holding on to:

- **"Saved" does not mean "the server has it."** A rejection lands in
  `sync_outbox` as `CONFLICT` and a row in `sync_conflicts`, surfaced on
  `/sync-status`. Until someone resolves it, the device and the server disagree.
  If you add a server-side rule, add the matching guard in the form, or the shop
  is told the thing worked and finds out hours later.
- **The device mints its own ids.** A locally created product is
  `product_<uuid>`; the server accepts it under its own id and echoes the
  device's back as `clientProductId`. That field is the ONLY link between the
  two rows — anything that dedupes products must match on it (see `mergeProducts`
  in `features/core/products/queries.ts`).

#### How a sync actually gets scheduled

Worth knowing before you touch anything in `features/core/sync`, because the
shape is not obvious and reading one file will mislead you.

**One scheduler owns the cadence.** `useOfflineStatus` paces the loop; manual
retries, the queue-recovery path and `useMultiDeviceSync`'s focus/reconnect
catch-up all funnel into the same `runSyncCycle()`. It used to be two schedulers
— an 18s one here and an 8s one in `useMultiDeviceSync` — whose separate
re-entrancy flags did not compose, so they ran overlapping cycles over the same
outbox rows.

**Cadence adapts to whether there is work.** The ladder is 2.5s → 8s → 20s → 45s
(`sync-cadence.ts`), stepping down one rung per genuinely quiet tick and snapping
back to the top the moment anything is queued or the network returns. So a queued
sale is retried faster than the old fixed interval managed, while an idle till
stops waking the radio. `useMultiDeviceSync` keeps only what is uniquely its own:
the cross-tab BroadcastChannel, focus/online catch-up, the 10-minute
authoritative snapshot, and the live stream below.

**The snapshot is a repair path, not a delivery path — keep it rare.** It
re-downloads every product, customer, bill, stock row and udhar entry, rebuilds
the local caches, and its announcement makes every query on screen refetch. At
60s it was most of an idle till's traffic (about 30 requests a minute per
counter, two-counter measurement); changes already arrive through the
incremental pull. Do not shorten it to make something "show up faster" — fix the
pull. The header's /health dot polls every 30s for the same reason; every sync
cycle probes before it sends anyway.

**A routine snapshot reads each table in full once a day, not every ten minutes.**
`useMultiDeviceSync` and the cloud bootstrap on load ask for a `routine` snapshot.
Each of bills, products (with the inventory stock merged onto them), customers, the
udhar ledger and purchase history keeps its own record of the device's last full
read, per shop, user and role (`kirana.snapshot.fullReadAt::<table>::<shop>::<user>:<role>`);
a routine run reads a table in full only when that record is a day old or the device
holds no rows of it, and otherwise leaves it to the incremental pull — except bills,
which re-read the last three days and remove nothing. Every explicit repair reads
everything: Sync now and remote support. The weight was real: bills grow with the shop's age (a
till doing a hundred a day reaches the 20,000-bill paging cap), the catalogue is
about 1.2 KB a product, and purchase history was re-pulled from its first row.
Traps: only the full bill window may quarantine, because a routine window's edge
moves daily and a bill dated by `createdAt` rather than `businessDate` can sit just
inside it on the device and just outside it on the server; the bills record is
written even when the paging cap cut the read short, or a shop past the cap would
be sent back to it every time; and a read that failed records nothing, so only that
table runs again.

**Other counters hear about a change at once, not on their cadence.** An idle
till's 45s rung was how long a sale took to reach the next counter. The visible
leader tab holds `GET /api/sync/events` open (`live-changes.ts`, read with fetch
because EventSource cannot send the auth and device headers); when a push applies
fresh events, or a REST write on a core data router succeeds, the server sends the
shop's *other* devices a bare `changes` nudge (`sync-live.js`) and they run a
cycle. Traps: the nudge carries no data — the pull is the same role-redacted read
as ever, and a lost nudge only falls back to the cadence; never mount the write
hook on `/api/sync`, because every pull acks with a write and counters would
prompt each other forever; the hub is in-process, so behind several API instances
a counter on another instance gets no nudge (slower, never wrong); and a nudge
arriving mid-cycle must queue one follow-up, since its write may have landed after
that cycle's pull.

**With the stream open, an idle till's backstop cycle is three minutes, not 45s.**
At 45s the idle loop was most of what a quiet till still sent (status, pull,
support commands and ack, every cycle). The ladder's last rung becomes 180s only
while a stream is open (`live-stream-state.ts`, read by `useOfflineStatus`), and
"open" means the server has spoken within the last 60s — it sends a keep-alive
every 25s, so a socket a proxy keeps alive but no longer delivers on is dropped
and reconnected rather than trusted. Work in the outbox still runs the fast rungs.
Traps: a stream change re-arms the timer from now without resetting the ladder,
so a dropped stream never leaves a three-minute wait running and a reconnect does
not buy a burst of fast cycles; keep the rung under the server's five-minute
"online" window, since each cycle's ack is what refreshes `lastSeenAt`; and
remote-support commands are drained at the top of a cycle, so queuing one nudges
its device (`nudgeDevice`) instead of waiting for the backstop.

**Database triggers populate the incremental feed.** Core mutations write
`ChangeLog` in the same transaction; a rollback also rolls back its feed entries.
PostgreSQL installs these through migrations (`000053`, `000076`, `000101`, `000147`).
Its sequences are not commit-ordered, so there the triggers also hold a per-shop lock
until commit and `src/db.js` numbers a transaction's changes in its last statement;
`docs/SYNC_LATE_COMMITS.md` says why neither half can go.
SQLite schema push does not run migrations, so both local setup/reset and the
test setup explicitly run `backend/scripts/install-sqlite-sync-triggers.js`.
Use the repository's `db:push` command, not a bare Prisma push. The 10-minute
snapshot hydration remains a catch-up path. The ack must keep firing regardless: it writes
`lastSeenAt`/`lastActiveAt` on the device row for device health and remote support.

- `useOfflineStatus` is a **subscription to one module-level engine**, not an
  engine per caller. Twenty components call it and most only want `isOnline`; when
  the interval and listeners lived in the hook body, each mount ran its own engine
  and the `useRef` re-entrancy guard was private to each, so they overlapped.
- `runSyncCycle` is **serialised in `sync-engine.ts`**. Callers arriving mid-cycle
  are coalesced, not dropped — one of them is the shopkeeper pressing Retry — and
  at most one follow-up is chained.
- Scheduled work is gated on `shouldRunScheduledNetworkWork()`: **visible AND
  background leader**. A hidden tab does no scheduled sync, by design. Manual
  calls bypass the gate.

**Traps that have already cost time:**

- A finished sync announces itself on `kirana:local-data-changed`, the same
  channel a local edit uses. Treating that as fresh work schedules another sync,
  which announces itself — a loop. Filter on `detail.type === "sync"`.
- So does every outbox status write a push makes, on `kirana:sync-queue-updated`:
  `SYNCING` before the request, then `SYNCED`, `FAILED`, `CONFLICT` or a deferred
  `PENDING`. Untagged, each one scheduled a cycle with nothing to send — two per
  push attempt from the two listeners, twice the traffic against a server that was
  already failing. They carry `type: "sync"` too, so the same filter skips them
  while counts and pages still refresh. The exception is a write that leaves a row
  due — `PENDING` with no deferral, a requeue — which is work, goes out untagged,
  and must keep prompting a sync.
- And so does the snapshot hydration, three times over: the subscription snapshot
  it saves, the purchase history it imports, and the import as a whole. It only
  ever writes server state, but announced itself outside the convention — typed
  `"cloud-hydration"`, the subscription write untagged altogether — so each
  hydration bought a cycle 450ms later, a forced queue recovery at 900ms and one
  more 250ms later from `useMultiDeviceSync`; when the minute's snapshot had been
  throttled, that last one ran a second whole hydration. All three carry
  `type: "sync"` now, and `useMultiDeviceSync` filters the family rather than a
  list of action names. Nothing a hydration says can be work: it enqueues no
  outbox rows, because the rows it writes are the server's already.
- `shouldPassSharedThrottle` **consumes** its token when it passes. Take it only
  once you know you will do the work, or you lock every other tab out for the
  interval having done nothing.
- An outbox row is eligible for push only when `PENDING`, or `FAILED` under the
  retry cap with its backoff elapsed. **`SYNCING` is not eligible** — a stranded
  row waits for `repairStaleSyncingOutboxEvents` (2 min), and that margin is
  deliberate: repairing sooner risks re-pushing an operation the server is still
  processing.
- The retry ladder is 2.5s, 5, 10, 20, 40, 80 then 120s for ordinary work, capped
  at 30s for bills, and retires at 12 attempts. Reconnecting clears the backoff
  but **not** the count, so a genuinely refused operation still retires.
- **Re-pointing references is a per-batch operation, never a per-row one.** When a
  local row is merged under its server id, every reference to the old id has to
  move with it — a queued bill's items, a stock movement, an outbox payload — so
  `replaceReferences` walks all twelve offline tables. That walk costs the same
  for two hundred ids as for one. Calling it per merged row measured 4.3s each on
  a shop holding the starter catalog, which made applying one 200-operation push
  over ten minutes of local work; `isSyncing` stayed true throughout, and it is
  the first thing `syncNow` checks, so the Sync Status screen's Force sync
  returned instantly having done nothing and only a reload recovered. Callers now
  pass a `Map` to `replaceLocalEntityId` and flush it once with
  `replaceReferencesMany` — after a push's results, after a pull page — **before**
  the batch or page is acknowledged. A reference must not outlive the page that
  replaced it.
- A merge that never runs leaves the local row behind as a second, permanently
  unsynced copy: `preserveLocalPending` keeps it and drops the server row it
  collides with, so that entity silently stops receiving updates, and the next
  server edit to it raises a conflict card for a decision nobody made. One
  interrupted catalog sync produced 120. `collapseSupersededLocalEchoes` sweeps
  them using the id map as proof, but the merge running on time is the real fix.
- A push carries up to `SYNC_BATCH_SIZE` operations and the server applies them
  one at a time. The client's timeout therefore **scales with the batch**
  (`syncPushTimeoutMs`), because the generic 30s POST budget is sized for one
  request. An abort does not stop the server: it commits everything and only the
  verdict is lost, which is the worst outcome available — the work is done and the
  rows still sit in `SYNCING` until the 2-minute repair frees them.
- **Per-row work on a batch path is the thing to look for.** Three separate
  defects in the same shape cost a new shop minutes of "backing up" on its first
  screen: an owner-PIN bcrypt per event rather than per approval (35s of the 43s
  a 560-product push took), a reference walk of twelve tables per merged row
  rather than per batch, and a `Collection.modify` that wrote all ~1,200 offline
  rows on each of those walks to change none of them. Before adding anything to
  a loop over push results or pull changes, ask what it costs times two hundred.
- Settling the outbox is a batch write for the same reason: every
  `kirana:sync-queue-updated` makes its listeners re-read the whole queue to
  recount, so marking rows SYNCED one at a time recounted a 575-row queue two
  hundred times per batch. It happens once, after the merges and the reference
  pass, because a row must not read settled before either has landed — and
  `acknowledgeCompletedPurchaseRows` has to run after that write, since it
  releases an optimistic purchase row only once its operation reads SYNCED.

**The invariant that keeps a till's queue alive:** a failure that is not the
operation's fault must never be able to retire it. `retry_count` rises only on
`FAILED`, and twelve of those remove a row from automatic sync for good — so
before this was separated, a shop on patchy wifi could strand a morning of sales
in about a dozen blips, recoverable only from the Sync Status screen. Push
failures are therefore classified (`sync-failure-classification.ts`):

| | Meaning | Outbox result |
|---|---|---|
| **Transient** — no status, 5xx, 408, 429, 401 | never got a verdict | back to `PENDING`, deferred, **no attempt spent**, reported as `skipped` |
| **Permanent** — a 4xx verdict | the server read it and refused | `FAILED`, parked for a human immediately |

The rule holds **per event** too, not only per batch. A push that returns 200 can
still fail one operation inside it, and the backend's `classifySyncError` marks
each result `retryable`: a write conflict that outlasted `serializableTransaction`,
a 5xx, a 408/425/429, `SYNC_DEPENDENCY_PENDING` and `SYNC_EVENT_IN_PROGRESS` are
`true`; `PERMISSION_DENIED` and business-rule refusals are `false`.
`isTransientSyncEventResult` reads that flag, so a retryable event takes the
transient row of the table above while its neighbours in the batch settle
normally. An explicit `retryable: false` always wins.

The transient deferral has its own ladder — 1s doubling to a 30s cap — sized by
the row's `transient_failures`, **never** by `retry_count`. A transient failure
does not move `retry_count`, so sizing the wait from it pinned the deferral at 1s,
and a till facing a 500ing server re-sent every scheduler tick for the length of
the outage. `transient_failures` rises on each deferral and is zeroed by any
verdict (`SYNCED`, `FAILED`, `CONFLICT`) or an explicit Retry. A reconnect lifts
the wait but keeps the count, the same treatment it gives `retry_count`.

Two consequences worth holding on to: a wifi blip no longer lights the "needs
review" banner, and a rejected operation stops wasting twelve attempts against an
endpoint that will keep saying no. Setting a row back to `PENDING` also sets
`sync_status: "pending_sync"` — it used to keep its old value, leaving a requeued
row reading `syncing` forever and eventually swept up as abandoned.

### 2. Money is paise, and storage is not yet exact

Arithmetic routes through paise helpers. **Storage does not**: most money columns
are still `Float`, with shadow `BigInt` columns on only a handful. It is fine in
practice — a double holds 2-decimal rupee values far past any shop's turnover —
but a raw `SUM()` in SQL bypasses the helpers, and no audit-grade claim survives
it. Finishing that migration is a known, deliberate piece of open work.

Rental and furniture tender reporting sums the journal's existing integer
`amountPaise` values before converting to rupees. The
[daily-closing tender guide](docs/DAILY_CLOSING_TENDERS.md) covers those readers,
their location and date rules, transaction behavior, tests, and performance evidence.

### 3. Packaging: one product, several sizes

A product sells in several packagings (`ProductSellingUnit`) under one of two
stock models on `Product.packagingMode`:

- **`pooled`** — every size draws on one base-unit pool. Loose rice: a 1 kg and a
  5 kg bag come out of the same sack.
- **`per_pack`** — each size carries its own `onHandQty`. The product total must
  equal `sum(onHandQty × conversionToBase)` or the server refuses the save.

Rules that are easy to violate:

- MRP **and cost** scale per pack. `Product.mrp` describes the DEFAULT pack only;
  a bigger size's ceiling is `mrp × (pack conversion ÷ default conversion)`.
- Switching between the two modes must **convert** the counts, not relabel them
  (`convertPackagingMode`).
- A counted pack holding stock cannot be removed — the server compares against
  the SAVED quantity, so zeroing and removing in one save is refused too. It
  genuinely takes two saves.

### 4. Verticals are a merge, not a module

A trade's navigation comes from three places that must agree: the shared `NAV`,
the pack's `pack.ts`, and `navConfig`. Every defect found auditing all twelve
trades was a silent-failure seam in that merge — an anchor that did not match, a
mistyped group name, a label collision. When adding a trade feature, check all
three.

## Things that will bite you

**i18n is enforced, in three ways.** English is the key catalogue — a missing
Hindi key fails typecheck. A hardcoded user-visible string fails
`i18n-hardcoded-strings`, and its allowlist is a **ratchet**: a listed file is a
ceiling, not a pass, and translating means lowering the number in the same
change. Hindi is the default language and its dictionary is split so first paint
blocks only on the shell and billing halves.

**The startup bundle has a hard gate at 300 kB gzip**, and
`scripts/check-bundle-size.mjs` carries a long record of what was tried and
rejected on measurement. Read it before optimising; several obvious ideas
(recharts chunking, per-vertical chunks, lowering `experimentalMinChunkSize`)
were measured and made things worse.

**SQLite passes races that PostgreSQL refuses.** SQLite queues concurrent
writers; PostgreSQL aborts the losing Serializable transaction (Prisma P2034),
which used to reach the client as a 500 while every local test stayed green.
Serializable transactions go through `serializableTransaction`
(`backend/src/lib/transactions.js`), which runs the loser again, in the same
order SQLite would have run them. Its callback may therefore run more than once:
keep webhooks, provider calls and metrics outside it. A conflict that outlasts
the retries answers 503, never 409, because the till's sync engine parks any 4xx
for a human. `tests/serializable-transaction.examples.js` fails on a raw
Serializable `$transaction`.

**On PostgreSQL, `$transaction(async tx => …)` is wrapped, because Prisma 5.14
reports a failed COMMIT as success.** The server used to answer "synced" for a sale
it had not saved, and the till dropped its only copy. `backend/src/lib/commit-outcome.js`,
installed once in `backend/src/db.js`, throws instead: `COMMIT_NOT_SAVED`, or
`COMMIT_OUTCOME_UNKNOWN` when the connection died and PostgreSQL could not be asked.
Both are 503, so the till keeps the change and sends it again, and an unknown one may
already be saved: every write a till can repeat needs its idempotency key. A callback
that swallows a database error now fails too, since PostgreSQL has already abandoned
that transaction. The price is one extra round trip per interactive transaction. A
separate `new PrismaClient()` does not have this protection.

**Roles are one catalogue, enforced in more than one place.** Four fixed roles —
`owner`, `admin` (Manager), `staff` (Cashier), `viewer` (read-only) — and what
each may do live in `backend/src/core/permissions/rbac.js`; the user object from
login and `/auth/me` carries that role's `permissions`. Owner/manager boundaries
are still drawn by `requireRole` on each route, and `tests/rbac-catalogue.examples.js`
fails if a bound route and the catalogue disagree. A viewer is refused every write
once, in `requireAuth` (a small allowlist keeps its session alive), and again per
event in sync push. On the till, `features/core/staff/role-access.ts` is the copy
(parity-tested against the server) that gates screens and the menus; the offline
outbox refuses to queue a viewer's change, and a viewer's sync pulls but never
pushes — the outbox outlives a logout, so pushing would strand the previous
cashier's sales. Adding a write route? The viewer gate already covers it. Adding a
screen only some roles may use? Add a rule to `ROUTE_ACCESS_RULES`.

**Tests passing is not the feature working.** The suites are large and green, and
the bugs that reached a shop were all found by driving the real screen or probing
a parser directly with what a shopkeeper would actually say. When you finish a
feature, use it.

## Running it locally

```bash
cd backend  && npm run dev     # :3000, reads backend/.env
cd frontend && npm run dev     # :5173
```

- The API's `ALLOWED_ORIGINS` trusts only 5173, 5174, 5500 and 51977, and it does
  **not** reload `.env` — pick a port from that list rather than editing the
  allowlist.
- A new shop boots in **Hindi**. Set `localStorage['kirana-os:ui-language:v1']`
  to `en` if you are matching English labels.
- Never clear IndexedDB to "reset" a session — the device licence lives there and
  the app will wipe every session on next boot.
- Working alongside another session? Use `node scripts/new-worktree.mjs <name>`.
  Two sessions in one checkout share one index and one branch, and they collide.

**Before believing anything you see in a browser, check which tree the port is
actually served from.** A stale dev server from another worktree is the most
expensive way to be wrong.

## Where the gates are

| Gate | Command |
|---|---|
| Frontend | `cd frontend && npm run prod:check` (typecheck, i18n, build, bundle, app check, tests last) |
| Backend | `cd backend && npm test` and `npm run prod:check` |
| Migrations | `cd backend && npm run migration:safety` |
| Release certification | `cd backend && npm run release:certify:local` |

`RELEASE_GATE.md` records the current decision and why. The local certification
skips the proofs that need infrastructure this machine does not have —
PostgreSQL, Redis, Docker, live smoke, object storage, the restore drill — so it
is evidence, not a substitute for CI.
