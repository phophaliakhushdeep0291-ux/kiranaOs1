import fs from "node:fs";
import { describe, expect, it } from "vitest";

describe("billing sensitive approval handoff", () => {
  it("uses the PIN entered for the current confirm attempt instead of the previous render", () => {
    const page = fs.readFileSync("src/features/core/billing/pages/BillingPage.tsx", "utf8");

    expect(page).toContain("approvalOverride?: NonNullable<typeof sensitiveApproval>");
    expect(page).toContain("const effectiveSensitiveApproval = approvalOverride ?? sensitiveApproval");
    expect(page).toContain("billingSensitiveApprovalCovers(sensitiveActions, nextBillType, effectiveSensitiveApproval)");
    expect(page).toContain("ownerPin: sensitiveActions.length > 0 ? effectiveSensitiveApproval?.ownerPin : undefined");
    // Through the ref: checking the PIN waits on the server, and the cart can change meanwhile.
    expect(page).toContain("handleConfirmRef.current = handleConfirm;");
    expect(page).toContain("handleConfirmRef.current(nextType, undefined, approval)");
    expect(page).not.toContain("setTimeout(() => handleConfirm(nextType), 0)");
  });
});
