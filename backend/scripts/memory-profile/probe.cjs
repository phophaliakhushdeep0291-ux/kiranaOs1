// Loaded into every measured Node process with NODE_OPTIONS=--require. It does nothing until it
// gets SIGUSR2, then answers one question from a file: what does this process say about its memory?
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const dir = process.env.MEMORY_PROFILE_DIR;
if (dir) {
  const file = (suffix) => path.join(dir, `${process.pid}.${suffix}`);
  const timers = process.env.MEMORY_PROFILE_TIMERS === "1" ? countTimers() : null;

  process.on("SIGUSR2", () => {
    const { id, gc } = JSON.parse(fs.readFileSync(file("ask"), "utf8"));
    const v8 = require("node:v8");
    if (gc) {
      v8.setFlagsFromString("--expose-gc");
      const collect = require("node:vm").runInNewContext("gc");
      collect();
      collect();
    }
    const answer = {
      id,
      memory: process.memoryUsage(),
      heap: v8.getHeapStatistics(),
      spaces: v8.getHeapSpaceStatistics().map((s) => ({ name: s.space_name, size: s.space_size, used: s.space_used_size })),
      code: v8.getHeapCodeStatistics(),
      cpu: process.cpuUsage(),
      resources: process.getActiveResourcesInfo(),
      timers: timers ? [...timers.values()] : undefined,
    };
    fs.writeFileSync(file("tmp"), JSON.stringify(answer));
    fs.renameSync(file("tmp"), file("answer"));
  });
  fs.writeFileSync(file("ready"), "");
}

/** Counts how often each timer fires, by delay and by the line that set it. Only for the idle-work part. */
function countTimers() {
  const seen = new Map();
  for (const name of ["setInterval", "setTimeout"]) {
    const original = globalThis[name];
    const wrapped = function (callback, delay, ...args) {
      const line = String(new Error().stack).split("\n").slice(2).find((l) => !l.includes("node:internal") && !l.includes("probe.cjs")) ?? "node";
      const origin = line.trim().replace(/^at /, "").replace(/file:\/\//, "").replaceAll(process.cwd() + "/", "");
      const key = `${name} ${delay} ${origin}`;
      const row = seen.get(key) ?? { kind: name, delay: Number(delay) || 0, origin, set: 0, fired: 0 };
      row.set += 1;
      seen.set(key, row);
      if (typeof callback !== "function") return original.call(this, callback, delay, ...args);
      return original.call(this, function (...inner) { row.fired += 1; return callback.apply(this, inner); }, delay, ...args);
    };
    for (const key of Object.getOwnPropertySymbols(original)) wrapped[key] = original[key];
    globalThis[name] = wrapped;
  }
  return seen;
}
