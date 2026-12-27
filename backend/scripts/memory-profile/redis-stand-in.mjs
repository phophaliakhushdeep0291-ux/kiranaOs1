// Not Redis. A stand-in that answers BullMQ and the worker heartbeat well enough for the real
// worker process to start, wait for work, take jobs from its queues and finish them, because no
// Redis is installed here. It keeps no stream, no retry and no schedule. It says how many
// commands the application sent, which a real Redis would receive too.
import net from "node:net";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const scripts = createRequire(new URL("../../package.json", import.meta.url))("bullmq/dist/cjs/scripts/index.js");
const scriptBySha = new Map(Object.values(scripts).filter((s) => s?.content).map((s) => [createHash("sha1").update(s.content).digest("hex"), s.name]));

const bulk = (v) => (v === null ? "$-1\r\n" : `$${Buffer.byteLength(String(v))}\r\n${v}\r\n`);
const encode = (v) => (v === undefined ? "+OK\r\n" : v instanceof Error ? `-${v.message}\r\n` : Array.isArray(v) ? `*${v.length}\r\n${v.map(encode).join("")}` : typeof v === "number" ? `:${Math.trunc(v)}\r\n` : bulk(v));

export async function startRedisStandIn() {
  const values = new Map();
  const waiting = new Map(); // queue name -> jobs not yet taken
  const blocked = new Map(); // marker key -> function that wakes the worker
  const next = new Map(); // queue name -> when its next scheduled job is due
  const commands = new Map();
  const unknown = new Set();
  const done = [];
  const taken = new Map(); // job id -> what the worker is busy with, and since when
  let jobId = 0;
  const queueOf = (key) => key.split(":")[1];
  const live = (key) => { const row = values.get(key); if (row && row.until <= Date.now()) values.delete(key); return values.get(key)?.value ?? null; };
  const take = (queue) => {
    const job = waiting.get(queue)?.shift();
    if (!job) return [0, 0, 0, next.get(queue) ?? 0];
    taken.set(job.id, { name: job.name, at: Date.now() });
    return [["name", job.name, "data", JSON.stringify(job.data), "opts", "{}", "timestamp", String(job.timestamp), "delay", "0", "priority", "0", "atm", "0"], job.id, 0, 0];
  };

  function script(name, keys, args) {
    if (name === "moveToActive") return take(queueOf(keys[0]));
    if (name === "moveToFinished") { const job = taken.get(String(args[0])); taken.delete(String(args[0])); done.push({ name: job?.name, seconds: Math.round((Date.now() - job?.at) / 100) / 10, target: String(args[4]), reason: String(args[4]) === "failed" ? String(args[3]).slice(0, 300) : undefined }); return take(queueOf(keys[0])); }
    if (name === "addJobScheduler") { const at = Date.now() + 3_600_000; const q = queueOf(keys[0]); next.set(q, Math.min(next.get(q) ?? Infinity, at)); return [`repeat:${jobId += 1}`, 3_600_000]; }
    if (["moveStalledJobsToWait", "extendLocks"].includes(name)) return [];
    if (["extendLock", "updateProgress", "addLog", "updateData"].includes(name)) return 1;
    unknown.add(`script ${name}`);
    return 0;
  }

  function run(parts, reply) {
    const [raw, ...a] = parts;
    const name = raw.toUpperCase();
    let label = name;
    let answer;
    if (name === "EVALSHA" || name === "EVAL") {
      const known = name === "EVALSHA" ? scriptBySha.get(a[0]) : scriptBySha.get(createHash("sha1").update(a[0]).digest("hex"));
      label = `script ${known ?? "unknown"}`;
      const keys = Number(a[1]);
      answer = script(known, a.slice(2, 2 + keys), a.slice(2 + keys));
    } else if (name === "BZPOPMIN") {
      const [marker, seconds] = a;
      if (waiting.get(queueOf(marker))?.length) answer = [marker, "0", "0"];
      else {
        const wake = (value) => { clearTimeout(timer); blocked.delete(marker); reply(value); };
        const timer = setTimeout(() => wake(null), Number(seconds) * 1000);
        blocked.set(marker, () => wake([marker, "0", "0"]));
        answer = reply;
      }
    } else if (name === "INFO") answer = "redis_version:7.2.4\r\nmaxmemory_policy:noeviction\r\n";
    else if (name === "PING") answer = "PONG";
    else if (name === "SET") { const px = a.findIndex((x) => String(x).toUpperCase() === "PX"); values.set(a[0], { value: a[1], until: px > 0 ? Date.now() + Number(a[px + 1]) : Infinity }); }
    else if (name === "GET") answer = live(a[0]);
    else if (name === "KEYS") answer = [...values.keys()].filter((k) => k.startsWith(a[0].replace(/\*$/, "")) && live(k) !== null);
    else if (["CLIENT", "SELECT", "HMSET", "HELLO", "AUTH", "QUIT"].includes(name)) answer = undefined;
    else if (["HSET", "DEL", "HSETNX"].includes(name)) answer = 1;
    else if (name === "HGETALL" || name === "HMGET") answer = name === "HMGET" ? a.slice(1).map(() => null) : [];
    else if (name === "HGET") answer = null;
    else { unknown.add(name); answer = new Error(`ERR the stand-in does not know ${name}`); }
    commands.set(label, (commands.get(label) ?? 0) + 1);
    if (answer !== reply) reply(answer);
  }

  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        let at = buffer.indexOf("\r\n");
        if (at < 0) return;
        const count = Number(buffer.toString("utf8", 1, at));
        const parts = [];
        let from = at + 2;
        while (parts.length < count) {
          at = buffer.indexOf("\r\n", from);
          if (at < 0) return;
          const size = Number(buffer.toString("utf8", from + 1, at));
          if (buffer.length < at + 4 + size) return;
          parts.push(buffer.toString("utf8", at + 2, at + 2 + size));
          from = at + 4 + size;
        }
        buffer = buffer.subarray(from);
        run(parts, (value) => { if (!socket.destroyed) socket.write(encode(value)); });
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `redis://127.0.0.1:${server.address().port}`,
    commands: () => Object.fromEntries([...commands].sort((a, b) => b[1] - a[1])),
    connections: () => sockets.size,
    unknown: () => [...unknown],
    reset: () => commands.clear(),
    finished: () => done,
    pending: () => [...[...waiting].flatMap(([queue, jobs]) => jobs.map((j) => `${j.name} still waiting in ${queue}`)), ...[...taken.values()].map((j) => `${j.name} running for ${Math.round((Date.now() - j.at) / 1000)} s`)],
    addJob(queue, name, data) {
      const list = waiting.get(queue) ?? waiting.set(queue, []).get(queue);
      list.push({ id: String(jobId += 1), name, data, timestamp: Date.now() });
      blocked.get(`bull:${queue}:marker`)?.();
    },
    async close() { for (const s of sockets) s.destroy(); await new Promise((resolve) => server.close(resolve)); },
  };
}
