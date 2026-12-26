import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareWithExceptions, findImports, scanModules } from "./helpers/module-boundaries.js";

// Needs no database. package.json runs it as pretest:source-contracts, which npm
// starts by itself before test:source-contracts, so `npm test` covers it too.

const LIST = "tests/module-boundary-exceptions.txt";

test("a module imports only another module's public files, apart from the listed exceptions", () => {
  const { violations } = scanModules(fileURLToPath(new URL("../src/modules", import.meta.url)));
  const list = readFileSync(new URL("./module-boundary-exceptions.txt", import.meta.url), "utf8");
  const problems = compareWithExceptions(violations, list, LIST);
  assert.ok(problems.length === 0, `\n\n${problems.join("\n\n")}\n`);
});

/** Scans a made-up modules folder, written outside backend/src and removed again. */
function scan(files) {
  const folder = mkdtempSync(join(tmpdir(), "module-boundaries-"));
  try {
    for (const [name, source] of Object.entries(files)) {
      mkdirSync(dirname(join(folder, "modules", name)), { recursive: true });
      writeFileSync(join(folder, "modules", name), source);
    }
    return scanModules(join(folder, "modules")).violations.map(({ importer, imported, line }) => `${importer}:${line} -> ${imported}`);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test("public files of another module, own files, packages and shared code are allowed", () => {
  assert.deepEqual(scan({
    "bills/bills.service.js": [
      'import { a } from "../shops/shops.service.js";',
      'import { b } from "../shops/shops.schema.js";',
      'import { c } from "../devices/devices.schemas.js";',
      'import d from "../shops/shops.routes.js";',
      'import { e } from "../devices/device.middleware.js";',
      'import { f } from "../ai/agent/agent.service.js";',
      'import { g } from "./totals.js";',
      'import { h } from "../../lib/logger.js";',
      'import { i } from "zod";',
      'import { j } from "node:fs";',
    ].join("\n"),
  }), []);
});

test("another module's internal file is caught, from a nested file too", () => {
  assert.deepEqual(scan({
    "ai/agent/tools/stock.js": '\nimport { factor } from "../../../inventory/rate-unit-factor.js";\n',
    "bills/bills.service.js": 'import "../shops/shops.controller.js";',
    "inventory/rate-unit-factor.js": "export const factor = 1;",
  }), [
    "ai/agent/tools/stock.js:2 -> inventory/rate-unit-factor.js",
    "bills/bills.service.js:1 -> shops/shops.controller.js",
  ]);
});

test("every way of writing an import is seen", () => {
  for (const source of [
    'import x from "../b/inner.js";',
    "import x from '../b/inner.js'",
    'import * as x from "../b/inner.js";',
    'import x, { y as z } from "../b/inner.js";',
    'import{x}from"../b/inner.js";',
    'import { from } from "../b/inner.js";',
    'import { "a name" as x } from "../b/inner.js";',
    'import {\n  x,\n  // a note with "quotes"\n  y,\n} from\n  "../b/inner.js";',
    'import "../b/inner.js";',
    'import x from "../b/inner.js" with { type: "json" };',
    'export { x } from "../b/inner.js";',
    'export { x as import } from "../b/inner.js";',
    'export * from "../b/inner.js";',
    'export * as x from "../b/inner.js";',
    'const x = await import("../b/inner.js");',
    'const x = await import(\n  /* why */ "../b/inner.js",\n);',
    "const x = await import(`../b/inner.js`);",
    'const x = `${(await import("../b/inner.js")).name}`;',
    'const x = [...await import("../b/inner.js")];',
    'const x = await import.defer("../b/inner.js");',
    'import x from "../../modules/b/inner.js";',
    'import x from "../../lib/../modules/b/inner.js";',
    'import x from "./../b/inner.js?fresh=1";',
  ]) {
    assert.deepEqual(scan({ "a/a.service.js": source }).map((line) => line.replace(/:\d+/, "")), ["a/a.service.js -> b/inner.js"], source);
  }
});

test("a path that leaves its own module and comes back is still its own", () => {
  assert.deepEqual(scan({ "a/deep/x.js": 'import y from "../../../modules/a/inner.js";\nimport z from "../../a/inner.js";' }), []);
});

test("imports inside comments, strings, templates and regular expressions are ignored", () => {
  // Each line is followed by a real import. A line that is misread hides it.
  for (const line of [
    '// import x from "../b/no.js";',
    '/* import x from "../b/no.js";\n   export * from "../b/no.js"; */',
    "const x = 'import y from \"../b/no.js\"';",
    'const x = "await import(\'../b/no.js\')";',
    'const x = "a \\" import \'../b/no.js\'";',
    'const x = `\nimport y from "../b/no.js";\n`;',
    "const x = `${a ? `import(\"../b/no.js\")` : { b: 1 }.b} import '../b/no.js'`;",
    'const x = /import "..\\/b\\/no.js"/;',
    'const x = /["\'`/*]/.test(y) || /[/]"/.test(y);',
    'if (y) /"/.test(y);',
    'const x = (a + b) / 2, y = "/";',
    'const x = a[0] / b, y = `/`;',
    'const x = i++ / 2, y = "/";',
    'const x = "https://example.test/*";',
    'const x = y.return / 2, z = "/";',
  ]) {
    const source = `${line}\nimport real from "../b/yes.js";`;
    assert.deepEqual(findImports(source).map(({ specifier }) => specifier), ["../b/yes.js"], line);
  }
});

test("names that only look like imports are ignored", () => {
  assert.deepEqual(findImports([
    'loader.import("../b/no.js");',
    'const routes = { import: "../b/no.js", export: "../b/no.js" };',
    "const here = import.meta.url;",
    "class Loader { async import(file) { return file; } }",
    'export { here };\nexport const from = "../b/no.js";',
  ].join("\n")), []);
  // An export without a path does not take the path of the statement after it.
  assert.deepEqual(findImports('export { a }\nimport b from "../b/yes.js"'), [{ specifier: "../b/yes.js", line: 2 }]);
});

test("a computed or escaped path is reported, because nobody can tell where it leads", () => {
  for (const source of [
    "await import(name);",
    'await import("../b/" + name);',
    "await import(`../b/${name}.js`);",
    'await import(ok ? "./x.js" : "../b/inner.js");',
    'import x from "\\u002e./b/inner.js";',
  ]) {
    assert.deepEqual(scan({ "a/a.service.js": source }), ["a/a.service.js:1 -> (unreadable-path)"], source);
  }
});

test("source the check cannot follow stops it, instead of passing", () => {
  for (const source of ['const x = "open', "const x = `open", "const x = `${open", "/* open", "const x = /open"]) {
    assert.throws(() => scan({ "a/a.service.js": source }), /a\/a\.service\.js.*cannot/, source);
  }
  assert.throws(() => scan({ "a/readme.md": "" }), /No source files found/);
});

test("installed, built and generated folders are not read", () => {
  const illegal = 'import x from "../../b/inner.js";';
  assert.deepEqual(scan({
    "a/a.service.js": "",
    "a/node_modules/x.js": illegal,
    "a/dist/x.js": illegal,
    "a/generated/x.js": illegal,
    "node_modules/x/x.js": illegal,
  }), []);
});

// Known limit, kept visible: the rule is about direct imports between modules. A
// file under src/core or src/domains may hand on an internal, and is not followed.
test("an internal file handed on by a layer outside src/modules is not followed", () => {
  assert.deepEqual(scan({
    "a/a.service.js": 'import { inner } from "../../domains/b/index.js";',
    "../domains/b/index.js": 'export * from "../../modules/b/inner.js";',
  }), []);
});

test("the exception list only allows what it names, and only while it is needed", () => {
  const old = { importer: "a/a.service.js", imported: "b/inner.js", line: 3 };
  const fresh = { importer: "a/deep/new.js", imported: "c/inner.js", line: 7 };
  const compare = (violations, ...lines) => compareWithExceptions(violations, ["# note", "", ...lines, ""].join("\n"), "list.txt");
  const oldLine = "a/a.service.js -> b/inner.js";
  const freshLine = "a/deep/new.js -> c/inner.js";

  assert.deepEqual(compare([old], oldLine), []);
  assert.deepEqual(compare([old, { ...old, line: 9 }], oldLine), [], "two imports of one file are one line");

  const [added, ...others] = compare([old, fresh], oldLine);
  assert.deepEqual(others, []);
  assert.match(added, /^NEW: a\/deep\/new\.js:7 imports c\/inner\.js, an internal file of "c"/);
  assert.match(added, /Instead: export what you need from a public file of "c" \(\*\.service\.js/);
  assert.ok(added.endsWith(freshLine), "the exact line to add is shown");

  const [unneeded, ...rest] = compare([], oldLine);
  assert.deepEqual(rest, []);
  assert.match(unneeded, /^NO LONGER NEEDED: .*Remove it from list\.txt/);
  assert.ok(unneeded.endsWith(oldLine));

  const kinds = (problems) => problems.map((problem) => problem.split(":")[0]);
  assert.deepEqual(kinds(compare([old], "a/* -> b/*")), ["NEW", "NO LONGER NEEDED"], "wildcards allow nothing");
  assert.deepEqual(kinds(compare([old], oldLine, oldLine)), ["REPEATED"]);
  assert.deepEqual(kinds(compare([old, fresh], freshLine, oldLine)), ["OUT OF ORDER"]);
});
