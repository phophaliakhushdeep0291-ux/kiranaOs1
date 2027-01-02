import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildReceiptHtml, writeReceiptWindow } from "@/features/core/receipts/receipt-print";
import { connectPrintButton, writeAndPrint } from "@/lib/print-page";
import { sampleReceiptSnapshot } from "@/features/core/settings/receipt-preview-sample";
import { DEFAULT_PRINTER_CONFIG } from "@/features/core/settings/printer-config";

/** A window that, like a browser's, drops its listeners on open() and loads on close(). */
function blankWindow() {
  const button = new EventTarget();
  const page = Object.assign(new EventTarget(), { print: vi.fn(), focus: vi.fn(), html: "", document: {} as Document });
  let loadListeners: EventListener[] = [];
  const listen = page.addEventListener.bind(page);
  page.addEventListener = ((type: string, listener: EventListener, options?: AddEventListenerOptions) => {
    if (type === "load") loadListeners.push(listener);
    listen(type, listener, options);
  }) as typeof page.addEventListener;
  page.document = {
    open: () => { loadListeners.forEach((listener) => page.removeEventListener("load", listener)); loadListeners = []; page.html = ""; },
    write: (html: string) => { page.html += html; },
    close: () => { page.dispatchEvent(new Event("load")); },
    querySelector: (selector: string) => selector === "[data-print]" && page.html.includes("data-print") ? button : null,
  } as unknown as Document;
  return { page: page as unknown as Window & { html: string; print: ReturnType<typeof vi.fn> }, button };
}

describe("printing a page the app wrote", () => {
  let opened: ReturnType<typeof blankWindow>;
  beforeEach(() => { opened = blankWindow(); });

  it("writes the page and prints it once, when it has loaded", () => {
    writeAndPrint(opened.page, "<h2>Scan to order</h2>");
    expect(opened.page.html).toBe("<h2>Scan to order</h2>");
    expect(opened.page.print).toHaveBeenCalledTimes(1);
    opened.page.dispatchEvent(new Event("load"));
    expect(opened.page.print).toHaveBeenCalledTimes(1);
  });

  it("makes a receipt's own Print button work without any script in the receipt", () => {
    const snapshot = sampleReceiptSnapshot(undefined, DEFAULT_PRINTER_CONFIG);
    expect(buildReceiptHtml(snapshot)).not.toMatch(/<script|onclick/i);
    writeReceiptWindow(opened.page, snapshot, { autoPrint: false });
    expect(opened.page.print).not.toHaveBeenCalled();
    opened.button.dispatchEvent(new Event("click"));
    expect(opened.page.print).toHaveBeenCalledTimes(1);
  });

  it("does nothing when there is no window or no button", () => {
    expect(() => connectPrintButton(null)).not.toThrow();
    expect(() => connectPrintButton(opened.page)).not.toThrow();
  });
});
