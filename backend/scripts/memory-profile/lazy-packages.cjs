// A changed copy in memory: the named packages are loaded at first use instead of at start.
// MEMORY_PROFILE_LAZY=twilio,openai,@sentry/node. No file is touched.
"use strict";
const { registerHooks } = require("node:module");
const path = require("node:path");

const real = (name) => `import { createRequire } from "node:module";
let loaded; const real = () => (loaded ??= createRequire(${JSON.stringify(path.resolve("package.json"))})(${JSON.stringify(name)}));`;
const SOURCES = {
  twilio: `${real("twilio")} export default { validateRequest: (...a) => real().validateRequest(...a) };`,
  openai: `${real("openai")} export default new Proxy(class {}, { construct: (_, a) => new (real().default ?? real())(...a), get: (_, k) => (real().default ?? real())[k] });`,
  "@sentry/node": `${real("@sentry/node")} export const init = (...a) => real().init(...a); export const captureException = (...a) => real().captureException(...a); export const close = (...a) => real().close(...a);`,
};
const lazy = new Set(String(process.env.MEMORY_PROFILE_LAZY || "").split(",").filter(Boolean));
for (const name of lazy) if (!SOURCES[name]) throw new Error(`No lazy copy is written for ${name}`);

if (lazy.size > 0) {
  registerHooks({
    resolve(specifier, context, next) {
      if (lazy.has(specifier) && context.conditions?.includes("import")) return { url: `memory-profile-lazy:${specifier}`, format: "module", shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.startsWith("memory-profile-lazy:")) return { format: "module", source: SOURCES[url.slice(20)], shortCircuit: true };
      return next(url, context);
    },
  });
}
