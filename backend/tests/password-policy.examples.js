import assert from "node:assert/strict";
import { assertNewPasswordAllowed, isEasilyGuessed } from "../src/modules/auth/password-policy.js";

const shopkeeper = ["Sharma Kirana Store", "Ramesh Sharma", "9829012345", "ramesh.sharma@example.com"];

for (const password of [
  "password1234", "Password@123", "P@ssw0rd@2024", "passwordpassword", "Admin@123456", "welcome@2024!", "iloveyou1234",
  "123456789012", "987654321098", "qwertyuiop12", "1q2w3e4r5t6y", "1qaz2wsx3edc", "abcdefghijkl",
  "aaaaaaaaaaaa", "121212121212", "............", "            ",
  "krishna12345", "jaishreeram1", "jaimatadi@786", "india@123456", "पासवर्ड१२३४५६",
  "9829012345ab", "+919829012345", "098290 12345", "Sharma@Kirana#123", "ramesh@sharma1",
]) {
  assert.equal(isEasilyGuessed(password, shopkeeper), true, `should be refused: ${password}`);
}

for (const password of [
  "mango-lassi-tuesday-47", "chai dukan subah sat", "blue kettle river", "correct horse battery", "neeli patang 7 baje",
  "नीली पतंग सुबह सात", "sharma-blue-kettle", "grandmother understand", "7392 8461 5520",
]) {
  assert.equal(isEasilyGuessed(password, shopkeeper), false, `should be allowed: ${password}`);
}

// Another person's name is not this person's detail, and missing details are fine.
assert.equal(isEasilyGuessed("vikramaditya-77", ["Asha", null, undefined, ""]), false);
assert.equal(isEasilyGuessed("vikramaditya-77", ["Vikramaditya"]), true);
// A detail holding pattern characters is plain text, not a pattern.
assert.equal(isEasilyGuessed("blue-kettle-river", ["A.*B (C+) [D]"]), false);

assert.throws(() => assertNewPasswordAllowed("password1234"), { statusCode: 400, code: "PASSWORD_TOO_COMMON" });
assert.doesNotThrow(() => assertNewPasswordAllowed("blue-kettle-river"));
console.log("New-password rules refuse common and personal passwords and allow ordinary phrases.");
