import * as z from "zod/mini";
import { en } from "zod/locales";

/**
 * The app's one way to import zod.
 *
 * This is zod's compact build: rules are functions passed to `.check()`, so only
 * the ones used are shipped. Importing "zod" itself adds about 14 kB gzip to
 * every shop's offline download and breaks the budget in check-bundle-size.mjs.
 *
 * The compact build carries no wording of its own, hence the locale. A missing
 * value keeps the plain "Required" rather than "expected string, received
 * undefined"; the server does the same in utils/validationMessage.js.
 */
z.config({
  ...en(),
  // "invalid_value" is a choice field: without it, a missing one lists its raw options.
  customError: (issue) =>
    issue.input === undefined && (issue.code === "invalid_type" || issue.code === "invalid_value") ? "Required" : undefined,
});

export { z };
