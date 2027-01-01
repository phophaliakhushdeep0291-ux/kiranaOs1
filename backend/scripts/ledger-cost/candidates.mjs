// Preload with `node --import ./scripts/ledger-cost/candidates.mjs`. LEDGER_COST names the
// candidates that start switched on, for example LEDGER_COST=narrow,periodOnce. The index
// candidate lives in the database, not here.
import { registerHooks } from "node:module";
import { load } from "./candidate-hooks.mjs";

registerHooks({ load });
globalThis.__ledgerCost = Object.fromEntries(
  String(process.env.LEDGER_COST || "").split(",").filter(Boolean).map((name) => [name, true]),
);
