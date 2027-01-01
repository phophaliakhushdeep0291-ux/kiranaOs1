import os from "node:os";
import path from "node:path";
import { mkdir, open, readFile, rename } from "node:fs/promises";

const VERSION = 1;

export function uncertainReceiptError(cause) {
  return Object.assign(new Error("Receipt delivery is uncertain", { cause }), {
    status: 409, code: "PRINT_DELIVERY_UNCERTAIN",
  });
}

function normalizePayloadFingerprint(value) {
  const fingerprint = String(value || "").trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(fingerprint) ? fingerprint : null;
}

export function defaultJournalPath() {
  return process.env.KIRANA_BRIDGE_JOB_JOURNAL
    ? path.resolve(process.env.KIRANA_BRIDGE_JOB_JOURNAL)
    : path.join(os.homedir(), ".kiranaos", "hardware-bridge-print-jobs.json");
}

export class PrintJobJournal {
  constructor(filePath = defaultJournalPath(), { maxJobs = 500 } = {}) {
    this.filePath = filePath;
    this.maxJobs = maxJobs;
    this.jobs = new Map();
    this.writeQueue = Promise.resolve();
  }

  async load() {
    let raw;
    try { raw = await readFile(this.filePath, "utf8"); }
    catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { throw new Error(`Print job journal is invalid JSON: ${this.filePath}`); }
    if (parsed?.version !== VERSION || !Array.isArray(parsed.jobs)) throw new Error(`Print job journal has an unsupported format: ${this.filePath}`);
    for (const row of parsed.jobs) {
      if (!row || typeof row.jobId !== "string" || !Number.isInteger(row.requestedCopies) || !Number.isInteger(row.completedCopies)) continue;
      const requestedCopies = Math.min(5, Math.max(1, row.requestedCopies));
      this.jobs.set(row.jobId, {
        requestedCopies,
        completedCopies: Math.min(requestedCopies, Math.max(0, row.completedCopies)),
        payloadFingerprint: normalizePayloadFingerprint(row.payloadFingerprint),
        ...(row.dispatchPending === true && { dispatchPending: true }),
        updatedAt: Number(row.updatedAt) || Date.now(),
      });
    }
    this.prune();
  }

  get(jobId) {
    const row = this.jobs.get(jobId);
    return row ? { ...row } : null;
  }

  async begin(jobId, requestedCopies, payloadFingerprint) {
    const normalizedFingerprint = normalizePayloadFingerprint(payloadFingerprint);
    if (!normalizedFingerprint) throw Object.assign(new Error("Print payload fingerprint is invalid"), { status: 400 });
    const existing = this.jobs.get(jobId);
    if (existing) {
      if (existing.requestedCopies !== requestedCopies) throw Object.assign(new Error("Print job id was already used with a different copy count"), { status: 409 });
      if (!existing.payloadFingerprint) {
        throw Object.assign(new Error("Print job predates payload verification; inspect the printer and use a new job id"), { status: 409 });
      }
      if (existing.payloadFingerprint !== normalizedFingerprint) {
        throw Object.assign(new Error("Print job id was already used for a different receipt payload"), { status: 409 });
      }
      if (existing.dispatchPending) throw uncertainReceiptError();
      return { ...existing };
    }
    this.jobs.set(jobId, { requestedCopies, completedCopies: 0, payloadFingerprint: normalizedFingerprint, updatedAt: Date.now() });
    try { this.prune(); }
    catch (error) { this.jobs.delete(jobId); throw error; }
    await this.persist();
    return this.get(jobId);
  }

  // Persist intent before the adapter sees any bytes. An interrupted call
  // cannot tell us whether paper was printed or a drawer was opened.
  async startCopy(jobId) {
    const row = this.jobs.get(jobId);
    if (!row || row.completedCopies >= row.requestedCopies) throw new Error("No remaining receipt copies");
    if (row.dispatchPending) throw uncertainReceiptError();
    row.dispatchPending = true;
    try { await this.persist(); }
    catch (error) {
      delete row.dispatchPending;
      throw error;
    }
  }

  async cancelUnsentCopy(jobId) {
    const row = this.jobs.get(jobId);
    if (!row?.dispatchPending) throw new Error("No pending receipt copy");
    delete row.dispatchPending;
    await this.persist();
  }

  async recordCopy(jobId) {
    const row = this.jobs.get(jobId);
    if (!row) throw new Error("Print job was not started");
    // Publish progress in memory only once the replacement journal is on disk.
    // A failed write must leave this copy blocked even without a restart.
    const next = { ...row, completedCopies: Math.min(row.requestedCopies, row.completedCopies + 1), updatedAt: Date.now() };
    delete next.dispatchPending;
    await this.persist({ jobId, next });
    return { ...next };
  }

  prune() {
    if (this.jobs.size <= this.maxJobs) return;
    const completed = [...this.jobs.entries()]
      .filter(([, row]) => row.completedCopies >= row.requestedCopies)
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    while (this.jobs.size > this.maxJobs && completed.length) this.jobs.delete(completed.shift()[0]);
    if (this.jobs.size > this.maxJobs) throw Object.assign(new Error("Too many unfinished print jobs; resolve the printer before accepting more"), { status: 507 });
  }

  persist(progress) {
    this.writeQueue = this.writeQueue.catch(() => undefined).then(async () => {
      const directory = path.dirname(this.filePath);
      await mkdir(directory, { recursive: true });
      const temporary = `${this.filePath}.${process.pid}.tmp`;
      const payload = JSON.stringify({
        version: VERSION,
        jobs: [...this.jobs.entries()].map(([jobId, row]) => ({ jobId, ...(progress?.jobId === jobId ? progress.next : row) })),
      });
      const handle = await open(temporary, "w", 0o600);
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, this.filePath);
      if (progress) this.jobs.set(progress.jobId, progress.next);
    });
    return this.writeQueue;
  }
}
