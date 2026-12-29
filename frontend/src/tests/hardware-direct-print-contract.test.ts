import { describe, expect, it, vi } from "vitest";
import { printHtmlViaHardwareBridge, PrintJobConflictError } from "@/features/core/hardware/local-hardware-bridge";
import fs from "node:fs";
import path from "node:path";

describe("direct hardware print safety contract", () => {
  const receiptSource = fs.readFileSync(path.resolve(process.cwd(), "src/features/core/receipts/receipt-print.ts"), "utf8");
  const bridgeSource = fs.readFileSync(path.resolve(process.cwd(), "../hardware-bridge/src/server.mjs"), "utf8");

  it("sends one rendered receipt while the bridge owns physical copy iteration", () => {
    expect(receiptSource).toContain("buildReceiptHtml(snapshot, { ...renderOptions, copies: 1 })");
    expect(receiptSource).toContain("copies: renderOptions.copies ?? 1");
  });

  it("does not auto-print a second path after an ambiguous direct-print failure", () => {
    expect(receiptSource).toContain("writeReceiptWindow(popup, snapshot, { ...options, copies: 1, autoPrint: false })");
    expect(receiptSource).toContain("avoid a duplicate receipt");
    expect(receiptSource).toContain("Retry same print job");
    expect(receiptSource).toContain("writeUncertainDirectPrintFallback(popup, snapshot, options, submitSameJob, error)");
  });

  it("distinguishes a blocked receipt retry from a missing acknowledgement", async () => {
    const submit = () => printHtmlViaHardwareBridge("http://127.0.0.1:17873", {
      jobId: "receipt:blocked", html: "Receipt", paperSize: "80mm", copies: 2, autoCut: true, cashDrawer: true,
    });
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ message: "Inspect the printer" }, { status: 409 }))
      .mockRejectedValueOnce(new DOMException("No reply", "AbortError")));
    try {
      await expect(submit()).rejects.toBeInstanceOf(PrintJobConflictError);
      await expect(submit()).rejects.toThrow(/Check the receipt and drawer/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("pulses the drawer once for a multi-copy job", () => {
    expect(bridgeSource).toContain("cashDrawer: cashDrawer && completedCopies === 0");
  });
});
