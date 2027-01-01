/**
 * Printing a page this app writes into a window of its own.
 *
 * Such a window inherits the app's Content-Security-Policy, which refuses any
 * script written into the page. A script tag or a click handler in the markup is
 * silently dropped, and the shop sees a page that never prints. So the page stays
 * plain HTML and the app does the printing.
 */

/** Makes the page's own "Print" button work. Mark that button with `data-print`. */
export function connectPrintButton(page: Window | null | undefined) {
  page?.document.querySelector("[data-print]")?.addEventListener("click", () => page.print());
}

/** Writes the page, then opens the print dialog once its pictures have loaded. */
export function writeAndPrint(page: Window, html: string) {
  page.document.open();
  page.document.write(html);
  // Between write() and close(): open() drops listeners, close() lets load fire.
  page.addEventListener("load", () => { page.focus(); page.print(); }, { once: true });
  page.document.close();
}
