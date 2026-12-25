import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { updateCustomerOrderSchema } from "../src/modules/orders/orders.schema.js";
import { parseCancellationSelection } from "../src/shared/customer-order-lines.js";
import { describeZodError } from "../src/utils/validationMessage.js";

/*
 * Four promises request validation makes that a zod upgrade can break without
 * failing anything else. Zod 4 broke the first and only helps with the second
 * where an array declares its maximum.
 */
const src = fileURLToPath(new URL("../src", import.meta.url));
const schemaFiles = fs.readdirSync(src, { recursive: true })
  .filter((file) => /schemas?\.js$/.test(file))
  .map((file) => path.join(src, file));
const schemas = [];
for (const file of schemaFiles) {
  for (const [name, schema] of Object.entries(await import(pathToFileURL(file)))) {
    if (schema instanceof z.ZodType) schemas.push({ id: `${path.relative(src, file)}#${name}`, name, schema });
  }
}
assert.ok(schemas.length > 200, "the sweep must actually find the schemas");

// ── 1. An edit writes only what was sent ─────────────────────────────────────
// Renaming a product must not also send mrp 0, cost 0 and stock 0.
const edits = schemas.filter(({ name }) => /^(update|edit|patch)/i.test(name));
for (const name of ["updateProductSchema", "updateCustomerSchema", "updateExpenseSchema", "updateOfferSchema"]) {
  const edit = edits.find((entry) => entry.name === name);
  assert.ok(edit, `${name} must be covered`);
  const [field, value] = name === "updateExpenseSchema" || name === "updateOfferSchema" ? ["title", "New title"] : ["name", "New name"];
  assert.deepEqual(Object.keys(edit.schema.parse({ [field]: value })), [field], `${name} added fields nobody sent`);
}
for (const { id, schema } of edits) {
  const result = schema.safeParse({});
  if (result.success) assert.deepEqual(Object.keys(result.data), [], `${id} added fields nobody sent`);
}

// ── 2. A hostile array is refused on its length ──────────────────────────────
// Without a maximum, a 2 MB body of junk entries builds about a million error
// objects (GHSA-mrhx-c7xc-m3w5). Upgrading zod does not fix that on its own.
const uncapped = new Set();
function findUncapped(schema, where, seen) {
  const def = schema?._zod?.def;
  if (!def || seen.has(schema)) return;
  seen.add(schema);
  if (def.type === "array") {
    const capped = (def.checks ?? []).some((check) => ["max_length", "length_equals"].includes(check._zod.def.check));
    if (!capped) uncapped.add(where);
    findUncapped(def.element, `${where}[]`, seen);
  }
  if (def.type === "object") {
    for (const [key, field] of Object.entries(def.shape)) findUncapped(field, `${where}.${key}`, seen);
  }
  for (const inner of [def.innerType, def.in, def.out, def.valueType, def.left, def.right, ...(def.options ?? [])]) {
    findUncapped(inner, where, seen);
  }
}
for (const { id, schema } of schemas) findUncapped(schema, id, new Set());
assert.deepEqual([...uncapped], [], "every array a request can carry needs a .max()");

const junk = Array(200_000).fill(0);
const bill = schemas.find(({ name }) => name === "confirmBillSchema").schema.safeParse({ items: junk });
assert.equal(bill.error.issues.filter((issue) => issue.path[0] === "items").length, 1, "one refusal, not one per entry");
const push = schemas.find(({ name }) => name === "pushBodySchema").schema.safeParse({ events: [], actions: junk });
assert.equal(push.error.issues.length, 1);
assert.match(push.error.issues[0].message, /Sync batch too large/);
// The one array a stranger can send without signing in.
assert.throws(() => parseCancellationSelection({ items: junk }), { code: "INVALID_CANCELLATION_SELECTION" });

// ── 3. Ids minted by an older phone are still accepted ───────────────────────
// Without crypto.randomUUID (old iOS, or the app opened over plain LAN http) the
// till builds an id from random bytes with no version digits. zod 4's uuid()
// refuses those, and the guest's order could never be accepted.
assert.equal(
  updateCustomerOrderSchema.parse({ status: "accepted", acceptanceKey: "3f2a9c10-7be4-0d51-22aa-9b8c7d6e5f40" }).acceptanceKey,
  "3f2a9c10-7be4-0d51-22aa-9b8c7d6e5f40",
);

// ── 4. A missing field is still called "Required" ────────────────────────────
// Including a choice field, which zod 4 reports under a different code.
const choice = z.object({ mode: z.enum(["cash", "upi"]) });
assert.equal(describeZodError(z.object({ name: z.string() }).safeParse({}).error), "Validation failed: name is required");
assert.equal(describeZodError(choice.safeParse({}).error), "Validation failed: mode is required");
assert.match(describeZodError(choice.safeParse({ mode: "gold" }).error), /mode: Invalid option/);

console.log(`Validation contract passed: ${edits.length} edit schemas add nothing, every array in ${schemas.length} schemas is capped, older device ids accepted`);
