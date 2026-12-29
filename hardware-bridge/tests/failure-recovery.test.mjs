import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { PrintJobJournal } from "../src/job-journal.mjs";
import { PrintJobExecutor } from "../src/print-executor.mjs";

const PAYLOAD_FINGERPRINT = "a".repeat(64);

for (const failure of ["paper out mid-print", "cable disconnected", "network disconnected", "printer powered off"]) {
  test(`${failure} can retry the same id without reprinting a confirmed receipt`, async (context) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "kiranaos-retry-test-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const journal = new PrintJobJournal(path.join(directory, "jobs.json"));
    await journal.load();
    let attempts = 0;
    let accepted = 0;
    const executor = new PrintJobExecutor({
      journal,
      buildBuffer: () => Buffer.from("receipt"),
      sendRaw: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error(failure);
        accepted += 1;
      },
    });
    const input = { jobId: `receipt:${failure.replaceAll(" ", "-")}`, copies: 1, payloadFingerprint: PAYLOAD_FINGERPRINT };
    await assert.rejects(() => executor.run(input));
    assert.equal(journal.get(input.jobId).completedCopies, 0);
    const recovered = await executor.run(input);
    assert.equal(recovered.completedCopies, 1);
    const duplicate = await executor.run(input);
    assert.equal(duplicate.duplicate, true);
    assert.equal(accepted, 1);
    assert.equal(attempts, 2);
  });
}

test("concurrent reuse of a job id for different receipt content is rejected", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kiranaos-payload-race-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const journal = new PrintJobJournal(path.join(directory, "jobs.json"));
  await journal.load();
  let releaseSend;
  const sending = new Promise((resolve) => { releaseSend = resolve; });
  const executor = new PrintJobExecutor({
    journal,
    buildBuffer: () => Buffer.from("receipt"),
    sendRaw: () => sending,
  });
  const first = executor.run({ jobId: "receipt:payload-race", copies: 1, payloadFingerprint: "b".repeat(64) });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(
    () => executor.run({ jobId: "receipt:payload-race", copies: 1, payloadFingerprint: "c".repeat(64) }),
    (error) => error.status === 409 && /different receipt payload/i.test(error.message),
  );
  releaseSend();
  await first;
});

test("a restart after dispatch but before progress is saved cannot print or open the drawer twice", async context => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "artha-print-crash-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "jobs.json");
  const journal = new PrintJobJournal(file);
  const dispatched = [];
  const executor = journal => new PrintJobExecutor({
    journal,
    buildBuffer: (input, index) => ({ receipt: input.jobId, drawer: input.cashDrawer && index === 0 }),
    sendRaw: async job => { dispatched.push(job); },
  });
  const input = { jobId: "receipt:crash-window", copies: 2, cashDrawer: true, payloadFingerprint: PAYLOAD_FINGERPRINT };
  // Stop at the same persisted state as a crash immediately after the adapter accepts the bytes.
  journal.recordCopy = async () => { throw new Error("lost journal write"); };
  await assert.rejects(() => executor(journal).run(input));
  const restarted = new PrintJobJournal(file);
  await restarted.load();
  await assert.rejects(() => executor(restarted).run(input), error => error.status === 409);
  assert.deepEqual(dispatched, [{ receipt: input.jobId, drawer: true }]);
});

test("a printer that receives bytes but never closes the socket cannot receive a blind retry", async context => {
  const { createServer } = await import("node:net");
  const { sendNetworkRaw } = await import("../src/adapters.mjs");
  const directory = await mkdtemp(path.join(os.tmpdir(), "artha-print-timeout-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const received = [];
  const sockets = new Set();
  const server = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("data", bytes => received.push(bytes));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  context.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const executor = new PrintJobExecutor({
    journal: new PrintJobJournal(path.join(directory, "jobs.json")),
    buildBuffer: () => Buffer.from("receipt"),
    sendRaw: bytes => sendNetworkRaw(bytes, { host: "127.0.0.1", port: server.address().port, timeoutMs: 350 }),
  });
  const input = { jobId: "receipt:timeout", copies: 1, payloadFingerprint: PAYLOAD_FINGERPRINT };
  await assert.rejects(() => executor.run(input));
  await assert.rejects(() => executor.run(input), error => error.status === 409);
  assert.equal(Buffer.concat(received).toString(), "receipt");
});

test("a failed journal save after printing the first copy blocks the next copy even before restart", async context => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "artha-print-save-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const journal = new PrintJobJournal(path.join(directory, "jobs.json"));
  const persist = journal.persist.bind(journal);
  let sent = 0;
  const executor = new PrintJobExecutor({
    journal,
    buildBuffer: () => Buffer.from("receipt"),
    sendRaw: async () => {
      sent++;
      journal.persist = async () => { throw new Error("disk full"); };
    },
  });
  const input = { jobId: "receipt:disk-full", copies: 2, payloadFingerprint: PAYLOAD_FINGERPRINT };
  await assert.rejects(() => executor.run(input), error => error.status === 409);
  journal.persist = persist;
  await assert.rejects(() => executor.run(input), error => error.status === 409);
  assert.equal(sent, 1);
});
