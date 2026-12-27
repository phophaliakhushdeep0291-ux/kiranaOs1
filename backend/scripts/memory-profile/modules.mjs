// What loading the code costs, before one request is served. Run as a child of run.mjs with
// --expose-gc. Every figure is taken after a garbage collection.
//   steps      loads the backend piece by piece and reads the memory after each piece
//   api|worker loads that process's code at once; MEMORY_PROFILE_LAZY can keep a package out
//   files      counts the loaded files and their text, by package
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const src = (file) => pathToFileURL(path.resolve("src", file)).href;
const scratch = mkdtempSync(path.join(os.tmpdir(), "memory-profile-modules-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

function reading() {
  gc(); gc();
  const out = path.join(scratch, "footprint.json");
  execFileSync("/usr/bin/footprint", ["-j", out, "-p", String(process.pid)], { stdio: "ignore" });
  const p = JSON.parse(readFileSync(out, "utf8")).processes[0];
  const malloc = Object.entries(p.categories).filter(([k]) => k.startsWith("MALLOC")).reduce((n, [, c]) => n + c.dirty, 0);
  const m = process.memoryUsage();
  return { footprint: p.auxiliary.phys_footprint, heapUsed: m.heapUsed, malloc, external: m.external, rss: m.rss };
}
const connect = async () => { const { default: db } = await import(src("db.js")); await db.$connect(); await db.shop.findFirst(); await Promise.all(Array.from({ length: 10 }, () => db.shop.count())); };
const APP = [["error tracking and settings", () => import(src("instrumentation.js"))]];
const STEPS = [
  ["Node itself", async () => {}],
  ["@sentry/node", () => import("@sentry/node")],
  ["express and its middleware", async () => { for (const n of ["express", "helmet", "compression", "cors", "express-rate-limit"]) await import(n); }],
  ["zod (the library)", () => import("zod")],
  ["openai", () => import("openai")],
  ["twilio", () => import("twilio")],
  ["ioredis, jsonwebtoken, bcryptjs", async () => { for (const n of ["ioredis", "jsonwebtoken", "bcryptjs"]) await import(n); }],
  ["Prisma client (its JavaScript)", async () => { process.getBuiltinModule("node:module").createRequire(path.resolve("package.json"))("./generated/postgres-prisma-client"); }],
  ["our own code and its zod schemas", async () => { await APP[0][1](); await import(src("app.js")); }],
  ["Prisma query engine, connected", connect],
  ["worker only: bullmq and the job handlers", async () => { await import("bullmq"); await import(src("workers/queues.js")); }],
];

const mode = process.argv[2];
const quiet = console.log;
console.log = () => {};
let result;
if (mode === "steps") {
  result = [];
  for (const [name, work] of STEPS) { await work(); result.push({ name, ...reading() }); }
} else if (mode === "files") {
  const { Session } = await import("node:inspector/promises");
  const session = new Session();
  session.connect();
  const rows = new Map();
  session.on("Debugger.scriptParsed", ({ params }) => {
    const file = params.url.replace(/^file:\/\//, "");
    if (!file.startsWith("/")) return;
    const name = file.match(/.*\/node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1] ?? (file.includes("/generated/") ? "generated Prisma client" : file.includes("/src/") ? "our own code" : "other");
    const row = rows.get(name) ?? { name, files: 0, characters: 0, bytesHeld: 0 };
    let wide = false;
    try { wide = /[^\u0000-\u00ff]/.test(readFileSync(file, "utf8")); } catch { /* not a file */ }
    row.files += 1; row.characters += params.length; row.bytesHeld += params.length * (wide ? 2 : 1); // V8 keeps text with a rupee sign or a long dash at two bytes a character
    rows.set(name, row);
  });
  await session.post("Debugger.enable");
  await import(src("instrumentation.js")); await import(src("app.js"));
  result = [...rows.values()].sort((a, b) => b.bytesHeld - a.bytesHeld);
  session.disconnect();
} else {
  await APP[0][1]();
  if (mode === "api") await import(src("app.js")); else { await import("bullmq"); await import(src("workers/queues.js")); }
  await connect();
  result = reading();
}
console.log = quiet;
process.stdout.write(`\n@@${JSON.stringify(result)}\n`, () => process.exit(0));
