# Where the backend's memory goes — 27 December 2026

**At rest, most of the memory is loaded program code, ours and that of the libraries. It is held twice, once in the API and once in the worker, whether or not a shop is selling.** With the worker on, a rush takes 150 to 170 MiB more than a freshly started server, and most of that is given back within a few quiet minutes. No sign of a leak in 20 rounds of sales, pulls and reports. One small experiment is worth trying: **start the server without `npm`, which stays in memory all day and does nothing. It saves about 25 MiB, roughly $0.25 a month at most.** The real saving may be $0, and is $0 while the backend is off.

Measured on commit `3a199cb5`, on a Mac with Node 26, with made-up shop data. No app code was changed. Production ran on Linux with Node 22, so **no figure here explains the review's 331 MiB**; the section "What carries over" says which conclusions should still hold. Numbers: `docs/evidence/memory-profile-2026-12-27.json`. Script: `backend/scripts/memory-profile/`.

## Each process

MiB of physical memory (macOS "footprint", which counts compressed pages too).

| When | npm | parent | API | worker | all | all without the worker |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 5 seconds after start | 25 | 14 | 176 | 124 | **340** | 215 |
| 4 idle minutes | 25 | 14 | 97 | 76 | **212** | 136 |
| Busy, highest seen | 26 | 14 | 266 | 203 | **509** | 306 |
| One quiet minute after the last busy round | 22 | 14 | 213 | 105 | **355** | 250 |
| Slow hour after a rush | 25 | 14 | 159 | 100 | **297** | 198 |

- `npm` and the small parent process are the wrappers. `npm` starts the parent, the parent starts the API and the worker.
- **It is not known whether production ran the worker** (`QUEUES_ENABLED=true`). Without it, subtract its column.
- The slow-hour row is the median of four runs; the others are one run each. Repeats agreed, apart from the native memory explained below.
- "Slow hour" is two tills open and asking for news as the real till does, with one sale every half minute. "Busy" is 220 sales, reports and lists as fast as the server answers, so no shop reaches it.
- The API and the worker give back most of what a rush takes, without a restart. The moment varies: after one quiet minute the API was at anything from 128 to 213 MiB in eight runs.
- The API alone differs by up to 30 MiB between two identical runs. Differences smaller than that say nothing unless one process explains them.

## What is inside

|  | JavaScript in use | held for JavaScript, empty | native memory | the rest | together |
| --- | ---: | ---: | ---: | ---: | ---: |
| API, 5 seconds after start | 59 | 65 | 34 | 18 | **176** |
| API, just after a rush | 73 | 68 | 98 | 26 | **264** |
| API, a quiet minute later | 57 | 4 | 52 | 22 | **135** |
| API, 4 idle minutes from start | 57 | 2 | 24 | 14 | **97** |
| Worker, 5 seconds after start | 41 | 40 | 30 | 13 | **124** |
| Worker, just after a rush | 65 | 43 | 45 | 26 | **179** |
| Worker, a quiet minute later | 37 | 4 | 42 | 22 | **105** |

- **Native memory** is what the parts not written in JavaScript hold. In the API after three busy rounds the system kept 84 MiB for it, but only 24 MiB was in use. The rest is free gaps that the Mac's allocator does not hand back. This is the least certain part of the picture for Linux.
- **The Prisma query engine** is a part of that native memory: 6 MiB in use at start and 12 after three rounds. Some of the gaps are its doing too; how many cannot be told.
- **Buffers outside the JavaScript heap** are about 4 MiB, also counted under native memory. No upload was part of the work.
- "The rest" is program data, thread stacks and the like.

### What loading the code costs

Added one after the other in one process, median of three (MiB). The right column is JavaScript that stays for good.

| Loaded | adds in all | JavaScript that stays |
| --- | ---: | ---: |
| Node itself | 14.4 | 4 |
| Sentry (`@sentry/node`) | 40.1 | 11.7 |
| Express and its middleware | 3.7 | 2.5 |
| Zod, the library | 3.1 | 2.8 |
| OpenAI | 1.9 | 1.7 |
| Twilio | 4.1 | 3.1 |
| ioredis, jsonwebtoken, bcryptjs | 3.1 | 1.2 |
| Prisma client, its JavaScript | 11.5 | 5.7 |
| **Our own code and its Zod schemas** | 61 | 23.6 |
| Prisma query engine, connected | 9.4 | 0.2 |
| Worker only: BullMQ and the job handlers | 8.5 | 4.3 |

- **Sentry is the costliest dependency by far**: without it the API starts 29 MiB smaller and the worker 26. It is loaded even when error tracking is off. Twilio costs about 4 MiB and OpenAI about 2, which is close to the noise.
- **Our own code is the largest item.** The worker loads nearly all of the API's code to run its few jobs. Node also keeps the text of all 1,802 loaded files, about 15 MiB in each process, worked out from their size.
- The two columns are not the same thing: the left one includes room for short-lived objects, part of which Node gives back later.

## Work that repeats while nobody sells

Almost nothing, and nothing that costs memory.

| Who | What | A minute |
| --- | --- | ---: |
| API, worker | Database statements of their own | 0 |
| API | Clearing expired rate-limit counters | 1 |
| Worker | Asking Redis for work: seven queues, every 5 seconds each | about 160 commands |
| Worker | Heartbeat to Redis, included above | 2 |
| Worker | BullMQ's own timers | 70 |
| `npm`, parent | Nothing | 0 |
| One open till, live stream connected | Health check every 30 seconds, sync cycle every 3 minutes | about 20 statements |
| One open till, live stream down | The same, sync cycle every 45 seconds | about 80 statements |

The till's rows are its cadence, read from its code, times the measured cost of each call: 61 statements for a whole cycle with nothing new, 35 of them for the pull and its receipt. Device heartbeats every 5 minutes add one or two a minute. The worker's nightly jobs (backup clean-up, the check of recent records, baselines) run once a day.

## Does it keep growing?

**No sign of a leak in 20 rounds.** Each round was the same work for the tills: 110 sales, pulls, two reconnects with 25 queued sales each, six reports and three lists. With the worker on, it also made the day's closing and ran the nightly check, which had more sales to go over every time. After each round the memory was read once garbage had been collected.

| After round | API, its JavaScript | worker, its JavaScript | API alone, its JavaScript | API, native | worker, native | API, all | worker, all |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 66.2 | 41.8 | 62 | 64 | 42 | 240 | 171 |
| 2 | 66.4 | 35.5 | 61.1 | 72 | 46 | 238 | 169 |
| 3 | 59.7 | 35.5 | 56.4 | 52 | 36 | 132 | 158 |
| 5 | 60.1 | 36.1 | 56.8 | 48 | 35 | 201 | 158 |
| 8 | 60.2 | 36.6 | 57 | 60 | 45 | 145 | 170 |
| 11 | 60.5 | 36.8 | 57.2 | 62 | 55 | 220 | 194 |
| 14 | 60.6 | 36.8 | 57.3 | 60 | 52 | 148 | 187 |
| 17 | 60.7 | 36.8 | 57.4 | 53 | 45 | 218 | 178 |
| 19 | 60.7 | 36.9 | 57.4 | 55 | 44 | 143 | 182 |
| 20 | 60.8 | 36.7 | 57.3 | 51 | 42 | 210 | 105 |

- **JavaScript in use rose slightly until about round 11 and then flattened out**: 0.3 MiB or less in the next nine rounds. This is the figure that would keep climbing if the code held on to things it no longer needs. A second series of 20 rounds, with and without the worker, did the same. The series in the table had no errors. In the second, one of 2,200 sales was refused on each server, while the Mac was busy with other work. With the worker, the database transaction had run out of time. Without it, the answer was only that the audit record could not be stored; I did not find out why.
- The other figures jump, because Node and the system decide when to hand memory back. The API's native memory moved between 48 and 105 MiB, up and down.
- After the last round nothing was forced. In one quiet minute the worker went from 179 to 105 MiB, and the API without a worker from 264 to 135. The API next to a worker is slower to give it back: it was still at 213.
- In the last three rounds the nightly check reported itself incomplete. That is the application's own limit of 2,000 records for one check, not a fault of memory.
- This says nothing about slow growth over days, or about paths this work does not touch, such as imports, AI answers and photo uploads.

## The experiment: start without npm

**The change:** the last command of the container's start line.

| | |
| --- | --- |
| Today | `npm run start:runtime` |
| Trial | `exec node scripts/start-production-runtime.js` |

Both run the same file. Today `npm` starts it and then waits beside it for as long as the server lives. Migrations still run first, as now.

| Eight runs each, in turns, worker on | today | without npm |
| --- | ---: | ---: |
| `npm` process, MiB | 25.2 (25.1 to 25.3) | 0 |
| All processes, 3 seconds after start, MiB | 339 (335 to 342) | 310 (309 to 316) |
| All processes, just after load, MiB | 484 (478 to 487) | 457 (454 to 464) |
| All processes, slow hour, MiB | 297 (268 to 321) | 250 (244 to 293) |
| Checkout, p95 of 960, ms | 25 (24 to 26) | 25 (24 to 28) |
| Reconnect with 10 queued sales, p95 of 192, ms | 394 (372 to 399) | 408 (380 to 497) |
| Statements for a cash sale / one synced sale / 25 queued sales | 66 / 87 / 1,934 | 66 / 87 / 1,934 |
| Errors | 0 | 0 |
| Ready after start, seconds | 1.0 | 0.8 |

- **The saving is the `npm` process itself**, about 25 MiB in every run, whatever the server was doing (22 only after its own garbage was forced out). The totals also move because the API and the worker differ from run to run, so do not read more than that from them.
- **Speed:** no clear difference in 25 pairs of runs, all counted. The table shows the eight taken while the Mac was quietest.
  - Checkout p95 was slower without `npm` in 10 of 25 pairs, with a median difference of −1%. Reconnect p95 was slower in 14 of 25, median +1.5%.
  - Single pairs differed by much more, in both directions. Leaving out the two pairs taken while other work overloaded the Mac changes little (0% and +1.5%).
  - A slowdown of one or two percent in the slowest reconnects therefore cannot be ruled out. I know of no reason for one: `npm` is not on the path of any request.
- **Answers:** 18 requests in a row gave the same answers (the lines within a bill can come in another order, see the end), with the same number of database statements each, and the same totals of bills, ledger, stock and dues at the end.
- **A killed API** in the middle of 25 queued sales: the whole container ended within a tenth of a second with exit code 1, which is what makes the platform start it again. After the restart all 25 sales were there exactly once: 5 were saved before the kill and the rest were accepted when sent again. The sale that was half done can stay reserved for two minutes and is answered "retry later" until then. All of this is the same with and without `npm`.
- **The platform's stop signal**, sent to the first process only, as in a container: the same clean shutdown, exit code 0, no process left behind.

**Expected saving:** about 25 MiB, all day, with or without the worker. At the review's rate (100 MiB for a month ≈ $0.98) that is **about $0.25 a month**. This is an infrastructure cost only; no shop will notice anything. The real saving may be $0:

- it is $0 while the backend is off;
- Railway's plans include some usage ($5 on Hobby, $20 on Pro), and only what goes above that is billed. At the review's $5.68 a month, Hobby would bill $0.68 above the minimum and could show the $0.25; Pro would show nothing.

**How to try it, when the backend is on again:** change that one command, deploy, and compare a normal week with the week before. The text `npm run start:runtime` is also checked in `scripts/production-check.js`, `scripts/release-gate.js` and four test files, so those change with the Dockerfile. The worker's heartbeat reports the app version that `npm` hands it; without `npm` it says `1.0.0`, which is also the version today.

**Undo it if any of these happens:** a deploy does not become healthy, the container does not restart after a crash, the log of a stop lacks `runtime_shutdown_complete`, checkout or reconnect p95 is more than 10% slower over the week, or the service's weekly average is less than 10 MiB lower. Undoing is putting the old command back.

## Considered and not proposed

Memory only, median of four runs each, all with the worker on. Start line as today except where it says so.

| MiB, all processes | start | busy | slow hour | the API alone, busy | the API alone, slow hour |
| --- | ---: | ---: | ---: | ---: | ---: |
| As today | 337 | 486 | 297 (268 to 321) | 275 (264 to 278) | 159 (138 to 176) |
| New space as in Node 22 with a limit over 2 GiB | 297 | 431 | 311 (278 to 318) | 253 (250 to 256) | 175 (139 to 181) |
| Small new space | 243 | 510 | 266 (264 to 307) | 360 (248 to 385) | 141 (135 to 173) |
| **Without npm (proposed)** | 310 | 458 | 250 (244 to 293) | 277 (274 to 283) | 146 (138 to 176) |
| Three packages at first use | 261 | 477 | 272 (243 to 287) | 270 (268 to 272) | 146 (125 to 163) |

In a slow hour the API settled at either about 140 or about 175 MiB, by chance, with every variant. Totals therefore differ by up to 50 MiB for no reason; the 25 MiB of `npm` are the only part that was the same in every run.

- **A smaller "new space"** (`NODE_OPTIONS=--max-semi-space-size=4`; the new space is where JavaScript puts short-lived objects). Looks best just after start, and is the wrong choice. In three of four runs the busy API took 70 to 110 MiB **more**, probably because short-lived objects ended up among the long-lived ones before they could be thrown away. In a slow hour it gains little, because Node gives the new space back by itself.
- **Loading Sentry, Twilio and OpenAI only when used.** The next thing to try. In a slow hour it saves very roughly as much as leaving out `npm`, and more just after start. But it changes app code, and most of it is Sentry, which is loaded even with `ERROR_TRACKING_ENABLED=false` (`src/lib/errorTracking.js:1`). If production had error tracking on, that part saves nothing.
- **Running the API without the parent process** when the worker is off would save another 14 MiB. The parent is what stops the whole container when one half dies, so it is needed whenever the worker is on.

## What carries over to production

Should hold on Linux with Node 22:

- `npm` stays in memory next to the server. That follows from the start line, not from the Mac. Its exact size there is not known.
- Which code is loaded, and that both processes load nearly all of it.
- The amount of JavaScript in use, roughly; the number of statements, Redis commands and timers, exactly.
- No growth in what the JavaScript holds.

May well differ:

- Every total in MiB. Railway counts memory in another way than macOS does.
- The new space. Node 22 sizes it by the container's memory limit, from 1 MiB up to 16 MiB for each half; Node 26 on this Mac took about 30.
- How fast memory is given back after a rush.
- The free gaps in native memory. Linux uses another allocator, which can keep more or fewer.

Not measured: Node 22, Linux, a real Redis (the worker ran against a small stand-in that answers its commands), error tracking switched on, many shops at once, and days of running. PostgreSQL (225 MiB in the review) and Redis (12 MiB) were outside this task.

## Questions for the owner

1. Did production run with `QUEUES_ENABLED=true`? It decides whether the worker's column counts at all.
2. Was `ERROR_TRACKING_ENABLED=true`? If not, Sentry took up to about 25 MiB in each process for nothing.
3. Which Railway plan is it, and does the service have a memory limit? The first decides whether any saving reaches the bill.
4. May a later session download Node 22, to repeat this on the version production uses? File `node-v22.24.0-darwin-arm64.tar.gz` from nodejs.org, 50 MB.
5. May it download Redis, to repeat the worker's figures against the real thing? File `redis-stable.tar.gz` from download.redis.io, 25 MB of source code, to be compiled here.

## Seen on the way, not changed

- When two tills save a sale in the same instant, over and over, one sale is sometimes refused with `WRITE_CONFLICT` after three tries (`billCounter.upsert`). The script therefore lets the two tills sell in turn.
- A till's pull with nothing new still costs about 35 database statements with its receipt. The task on unnecessary sync reads covers this.
- The Dockerfile's health check starts a whole Node process every 30 seconds. Railway has its own health check and probably ignores this one, which I could not confirm. If it does run, it adds a short peak twice a minute.
- Each process opens as many as 17 database connections here, because Prisma takes two for each processor plus one: 34 with the worker. On a larger host it would take more, and every connection costs PostgreSQL memory. If the production `DATABASE_URL` sets no `connection_limit`, look at this together with PostgreSQL's 225 MiB.
- When the database refuses a connection, a signed-in till can be answered "Invalid or expired token" (401) instead of a server error, because `src/middleware/auth.js:145` turns every failure into that answer. From reading the till's code, it then renews its sign-in and does not sign the cashier out.
- The lines of a bill are read without a fixed order (`include: { items: true }` in `bills.service.js`). In two of the comparisons the two servers gave the lines of some bills in a different order, with the same content. A reprint may therefore list them differently.
- The nightly check of recent records is meant to look back from the time its job was made (`assurance.worker.js:26`), but `src/workers/index.js:41` hands the job on without that time, so it looks back 26 hours from whenever it starts. If it starts more than two hours late, for example because the worker was down, the oldest records in the gap are never checked. Handing the time on may not be the whole repair, because a repeating job can be made long before it runs.
