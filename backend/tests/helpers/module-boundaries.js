import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// THE RULE: a file in src/modules/<a>/ may import another module's public files,
// and nothing else from it. The kind of file decides, so there is no second list
// to maintain:
//   service     what a module does for others; most cross-module imports are these
//   schema(s)   the shape of its input; five modules spell the name with an "s"
//   routes      what app.js mounts
//   middleware  written to be put on other modules' routes, e.g. requireFeature
// Controllers, providers, rules, constants and plain helpers are internal.
const PUBLIC_FILE = /\.(?:service|schemas?|routes|middleware)\.js$/;
const PUBLIC_KINDS = "*.service.js, *.schema.js, *.routes.js or *.middleware.js";

const SOURCE_FILE = /\.[cm]?js$/;
const SKIPPED_FOLDERS = new Set(["node_modules", "dist", "generated"]);

// Stands in for the imported file when the path is not written out in the source.
// Reported rather than ignored: otherwise import(`../${name}/x.js`) is a way round.
const UNREADABLE = "(unreadable-path)";

/** Every import inside `modulesRoot` that breaks the rule, plus the files read. */
export function scanModules(modulesRoot) {
  const root = path.resolve(modulesRoot);
  const files = sourceFiles(root);
  if (files.length === 0) throw new Error(`No source files found in ${root}`);

  const violations = [];
  for (const file of files) {
    const importer = toPosix(path.relative(root, file));
    for (const { specifier, line } of findImports(readFileSync(file, "utf8"), importer)) {
      const imported = specifier === null ? UNREADABLE : pathInside(root, file, specifier);
      if (imported === null || owner(imported) === owner(importer)) continue;
      if (PUBLIC_FILE.test(imported)) continue;
      violations.push({ importer, imported, line });
    }
  }
  return { files, violations };
}

/** Problems to fix, in words. Empty when the code and the exception list agree. */
export function compareWithExceptions(violations, listText, listName) {
  const problems = [];
  const listed = listText.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  const found = new Map(violations.map((violation) => [entryFor(violation), violation]));

  for (const [entry, { importer, imported, line }] of found) {
    if (listed.includes(entry)) continue;
    problems.push(imported === UNREADABLE
      ? `NEW: ${importer}:${line} imports a path that is computed or escaped, so this check cannot tell whose file it is.\n`
        + "  Instead: write the path as a plain string."
      : `NEW: ${importer}:${line} imports ${imported}, an internal file of "${owner(imported)}".\n`
        + `  Instead: export what you need from a public file of "${owner(imported)}" (${PUBLIC_KINDS}) and import that.`);
    problems[problems.length - 1] += `\n  Only if a reviewer agrees it must stay, add to ${listName}:\n  ${entry}`;
  }

  listed.forEach((entry, index) => {
    if (listed.indexOf(entry) !== index) problems.push(`REPEATED: remove the second copy of this line from ${listName}:\n  ${entry}`);
    else if (!found.has(entry)) problems.push(`NO LONGER NEEDED: nothing in the code matches this line. Remove it from ${listName}:\n  ${entry}`);
    if (index > 0 && entry < listed[index - 1]) problems.push(`OUT OF ORDER: in ${listName}, move this line above "${listed[index - 1]}":\n  ${entry}`);
  });
  return problems;
}

export function entryFor({ importer, imported }) {
  return `${importer} -> ${imported}`;
}

/**
 * The path written in every import and re-export of a source text, with its line.
 * `specifier` is null where the path is computed or escaped.
 */
export function findImports(source, name = "source") {
  const tokens = tokenize(source, name);
  const imports = [];
  tokens.forEach((token, index) => {
    if (token.text !== "import" && token.text !== "export") return;
    if (isPropertyName(tokens, index)) return;
    const specifier = token.text === "import" && dynamicImport(tokens, index + 1) || staticImport(tokens, index + 1);
    if (specifier) imports.push({ specifier: specifier.path, line: lineOf(source, token.at) });
  });
  return imports;
}

/** import("x"), and the newer import.defer("x") and import.source("x"). */
function dynamicImport(tokens, start) {
  let open = start;
  if (tokens[open]?.text === "." && tokens[open + 1]?.text !== "meta") open += 2;
  if (tokens[open]?.text !== "(") return null;

  const argument = tokens[open + 1];
  const isWholeArgument = [",", ")"].includes(tokens[open + 2]?.text);
  if (argument?.type === "string" && isWholeArgument) return { path: plainText(argument) };

  // A method that happens to be called import: `import(file) { … }`.
  let close = open;
  for (let depth = 0; close < tokens.length; close += 1) {
    if (tokens[close].text === "(") depth += 1;
    else if (tokens[close].text === ")" && (depth -= 1) === 0) break;
  }
  return tokens[close + 1]?.text === "{" ? null : { path: null };
}

/** import "x", import … from "x", export { … } from "x" and export * from "x". */
function staticImport(tokens, start) {
  if (tokens[start]?.type === "string" && tokens[start - 1].text === "import") return { path: plainText(tokens[start]) };
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    const { type, text } = tokens[index];
    if (text === "{") depth += 1;
    else if (text === "}") depth -= 1;
    else if (depth === 0 && text === "from" && tokens[index + 1]?.type === "string") return { path: plainText(tokens[index + 1]) };
    // `export { a }` without a path ends where the next statement starts.
    else if (depth === 0 && (text === "import" || text === "export")) return null;
    else if (type !== "word" && type !== "string" && text !== "," && text !== "*") return null;
  }
  return null;
}

const SPACE = /\s+|\/\/[^\n\r\u2028\u2029]*|\/\*[\s\S]*?\*\//y;
const NUMBER = /\d[\w.]*/y;
const WORD = /(?:[\p{ID_Continue}$\u200c\u200d]|\\u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\}))+/yu;
const STRING = /"(?:[^"\\\n\r]|\\(?:\r\n|[\s\S]))*"|'(?:[^'\\\n\r]|\\(?:\r\n|[\s\S]))*'/y;
const TEMPLATE_PART = /(?:[^`\\$]|\\[\s\S]|\$(?!\{))*(?:`|\$\{)/y;
const REGEX = /\/(?:[^/\\[\n\r]|\\[^\n\r]|\[(?:[^\]\\\n\r]|\\[^\n\r])*\])+\/[\w$]*/y;
const PUNCTUATION = /\.\.\.|\+\+|--|[^\s]/yu;

const WORDS_BEFORE_A_REGEX = new Set(["await", "case", "delete", "do", "else", "extends", "in", "instanceof", "new", "of", "return", "throw", "typeof", "void", "yield"]);
const WORDS_BEFORE_A_CONDITION = new Set(["for", "if", "while", "with"]);

/**
 * Just enough JavaScript to know what is code and what is a comment, string,
 * template or regular expression. backend has no parser among its dependencies.
 *
 * It stops with an error on text it cannot follow. Guessing could swallow the
 * rest of a file, imports included, and still report a pass.
 */
function tokenize(source, name) {
  const tokens = [];
  const braces = []; // true where the "{" came from a template's "${"
  const parens = []; // true where the "(" opened an if, for, while or with
  let closedCondition = false;
  let at = source.startsWith("#!") ? source.search(/[\n\r]|$/) : 0;

  const read = (pattern) => {
    pattern.lastIndex = at;
    return pattern.exec(source)?.[0];
  };
  const add = (type, text) => {
    tokens.push({ type, text, at });
    at += text.length;
  };
  const required = (pattern, what) => read(pattern)
    ?? fail(`${name}:${lineOf(source, at)}: this check cannot read the ${what} here`);
  const templatePart = (opening) => {
    const start = at;
    at += 1;
    const text = opening + required(TEMPLATE_PART, "template string");
    at = start;
    const goesOn = text.endsWith("${");
    if (goesOn) braces.push(true);
    // Only a template with nothing filled in is a plain string.
    add(goesOn ? "punctuation" : opening === "`" ? "string" : "template end", text);
  };

  while (at < source.length) {
    const space = read(SPACE);
    if (space) { at += space.length; continue; }

    const character = source[at];
    const previous = tokens.at(-1);
    if (character === "`") templatePart("`");
    else if (character === "}" && braces.pop()) templatePart("}");
    else if (character === '"' || character === "'") add("string", required(STRING, "string"));
    else if (source.startsWith("/*", at)) required(SPACE, "comment");
    else if (character === "/" && regexCanStart(tokens, closedCondition)) add("regex", required(REGEX, "regular expression"));
    else if (/\d/.test(character)) add("number", read(NUMBER));
    else if (read(WORD)) add("word", read(WORD));
    else {
      if (character === "{") braces.push(false);
      if (character === "(") parens.push(WORDS_BEFORE_A_CONDITION.has(previous?.text) && !isPropertyName(tokens, tokens.length - 1));
      if (character === ")") closedCondition = parens.pop() ?? false;
      add("punctuation", read(PUNCTUATION));
    }
  }
  if (braces.includes(true)) fail(`${name}: this check cannot find the end of a template string`);
  return tokens;
}

/** Whether a "/" here starts a regular expression rather than a division. */
function regexCanStart(tokens, closedCondition) {
  const previous = tokens.at(-1);
  if (!previous) return true;
  if (previous.type === "word") return WORDS_BEFORE_A_REGEX.has(previous.text) && !isPropertyName(tokens, tokens.length - 1);
  if (previous.type !== "punctuation") return false;
  if (previous.text === ")") return closedCondition;
  return !["]", "}", "++", "--"].includes(previous.text);
}

/** thing.import and this.#import are names, not keywords. */
function isPropertyName(tokens, index) {
  return [".", "#"].includes(tokens[index - 1]?.text);
}

function plainText({ text }) {
  return text.includes("\\") ? null : text.slice(1, -1);
}

/** Where an import leads, relative to `root`, or null when that is outside it. */
function pathInside(root, importer, specifier) {
  if (!/^(?:\.{0,2}\/|file:)/.test(specifier)) return null; // an npm or node: package
  const target = fileURLToPath(new URL(specifier, pathToFileURL(importer)));
  const relative = toPosix(path.relative(root, target));
  return relative === "" || relative === ".." || relative.startsWith("../") ? null : relative;
}

function sourceFiles(folder) {
  return readdirSync(folder, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) return SKIPPED_FOLDERS.has(entry.name) ? [] : sourceFiles(full);
      return SOURCE_FILE.test(entry.name) ? [full] : [];
    });
}

function owner(file) {
  return file.split("/")[0];
}

function toPosix(file) {
  return file.split(path.sep).join("/");
}

function lineOf(source, at) {
  return source.slice(0, at).split("\n").length;
}

function fail(message) {
  throw new Error(message);
}
