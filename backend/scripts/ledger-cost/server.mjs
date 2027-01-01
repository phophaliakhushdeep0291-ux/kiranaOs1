// The PostgreSQL test server: which database a stage uses, and nothing else. Every database this
// script touches is one it made itself, and its name starts with `artha_test_20`.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
export const PREFIX = "artha_test_20";

export function databaseUrl(name, options = {}) {
  const source = process.env.LEDGER_COST_SERVER_URL || process.env.POSTGRES_TEST_DATABASE_URL;
  if (!source) throw new Error("Set POSTGRES_TEST_DATABASE_URL to a PostgreSQL test server.");
  if (name !== "postgres" && !name.startsWith(PREFIX)) throw new Error(`Refusing to use "${name}": only databases named ${PREFIX}* belong to this script.`);
  const url = new URL(source);
  url.pathname = `/${name}`;
  url.search = "";
  for (const [key, value] of Object.entries({ schema: "public", sslmode: "disable", ...options })) url.searchParams.set(key, value);
  return url;
}

/** A plain client that runs one statement at a time on one connection, outside the application's own. */
export function openAdmin(name) {
  const { PrismaClient } = require("../../generated/postgres-prisma-client");
  return new PrismaClient({ datasources: { db: { url: String(databaseUrl(name, { connection_limit: 1 })) } } });
}
