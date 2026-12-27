import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import db from "../src/db.js";
import { pushOfflineActions } from "../src/modules/sync/sync.service.js";

/**
 * A credit limit is enforced at the counter, never by losing a sale.
 *
 * Two tills can each see ₹1,200 owed on a ₹2,000 limit and each give ₹700 of
 * credit with no connection. Whichever syncs second is over the limit, and its
 * cashier was never asked. Refusing it would leave the goods sold and the debt
 * unrecorded, so it is accepted and the audit log says the owner did not approve.
 * A till that did ask must still have been told the right PIN.
 */

const pin = "4242";
const shop = await db.shop.create({ data: { name: "Credit limit proof", ownerName: "Owner", city: "Indore", address: "1 Test Road" } });
const owner = await db.user.create({
  data: { shopId: shop.id, name: "Owner", mobile: "9000000402", role: "owner", passwordHash: await bcrypt.hash("password", 10), pinHash: await bcrypt.hash(pin, 10) },
});
const user = { userId: owner.id, id: owner.id, role: "owner", shopId: shop.id };
const customer = await db.customer.create({ data: { shopId: shop.id, name: "Meena", mobile: "9000000455", type: "udhar", udharLimit: 2000 } });

let sequence = 0;
async function sellOnCredit(amount, approval = {}) {
  sequence += 1;
  const id = `bill_credit_${sequence}`;
  const event = {
    eventId: `event_${id}`, clientEventId: `event_${id}`, type: "CREATE_BILL",
    payload: {
      localBillId: id, clientBillId: id, idempotencyKey: id,
      billType: "normal_sale", customerId: customer.id, customerName: "Meena",
      items: [{ name: "Shirt", quantity: 1, enteredUnit: "piece", ratePerRateUnit: amount, gstRate: 0 }],
      payments: [], creditAmount: amount, actualAmount: amount, buyerPaidAmount: 0,
      ...approval,
    },
  };
  const result = await pushOfflineActions(shop.id, [event], user);
  return { result, bill: await db.bill.findFirst({ where: { shopId: shop.id, clientBillId: id } }) };
}
const audits = (action) => db.auditLog.count({ where: { shopId: shop.id, action } });
const owed = async () => (await db.customer.findUniqueOrThrow({ where: { id: customer.id } })).udharAmount;

const within = await sellOnCredit(1200);
assert.ok(within.bill, `credit inside the limit is an ordinary bill: ${JSON.stringify(within.result)}`);
assert.equal(await audits("BILL_CREDIT_LIMIT_EXCEEDED"), 0);

const unasked = await sellOnCredit(900);
assert.ok(unasked.bill, "a sale that already happened must not be refused over a limit nobody was asked about");
assert.equal(await owed(), 2100, "and the debt must be on the customer's account");
assert.equal(await audits("BILL_CREDIT_LIMIT_EXCEEDED"), 1, "the owner can see it went over without approval");
assert.equal(await audits("BILL_CREDIT_LIMIT_APPROVED"), 0);

const approved = await sellOnCredit(100, { sensitiveActions: ["credit_limit_exceeded"], ownerPin: pin, reason: "Regular customer" });
assert.ok(approved.bill, `the owner's PIN lets the bill through: ${JSON.stringify(approved.result)}`);
assert.equal(await audits("BILL_CREDIT_LIMIT_APPROVED"), 1);
assert.equal(await audits("BILL_CREDIT_LIMIT_EXCEEDED"), 1);

const wrongPin = await sellOnCredit(100, { sensitiveActions: ["credit_limit_exceeded"], ownerPin: "9999", reason: "Regular customer" });
assert.equal(wrongPin.bill, null, "an approval with the wrong PIN is not an approval");

const discounted = await sellOnCredit(100, { items: [{ name: "Shirt", quantity: 1, enteredUnit: "piece", ratePerRateUnit: 1000, gstRate: 0 }], discount: 900 });
assert.equal(discounted.bill, null, "setting the credit limit aside must not excuse a large discount");

console.log("Credit limit sync examples passed");
