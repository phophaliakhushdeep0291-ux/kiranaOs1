import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * A hook called from a plain function compiles, type-checks and renders. It throws
 * only when somebody presses the button.
 *
 * Moving text into the translation catalogue put `const { t } = useAppLanguage()` at
 * the top of eight ordinary helpers. Every Add button on the guest's table menu did
 * nothing, and no GST file could be downloaded, with the whole suite green.
 */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "tests" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.(test|d)\.ts/.test(entry.name) ? [path] : [];
  });
}

/** The name a function is known by, or null for a callback that has none. */
function functionName(node: ts.SignatureDeclaration): string | null {
  if (node.name) return node.name.getText();
  return ts.isVariableDeclaration(node.parent) ? node.parent.name.getText() : null;
}

function misplacedHooks(path: string, source: string): string[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useAppLanguage") {
      let owner: ts.Node | undefined = node.parent;
      while (owner && !ts.isFunctionLike(owner)) owner = owner.parent;
      const name = owner ? functionName(owner as ts.SignatureDeclaration) : null;
      // Components and hooks only. An unnamed callback is fine inside forwardRef/memo.
      const wrapped = owner && ts.isCallExpression(owner.parent) && /^(React\.)?(forwardRef|memo)$/.test(owner.parent.expression.getText());
      if (!wrapped && !(name && /^([A-Z]|use[A-Z])/.test(name))) {
        found.push(`${path}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} in ${name ?? "a callback"}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe("translation hook placement", () => {
  it("recognises the mistake it is here to stop", () => {
    expect(misplacedHooks("a.tsx", "function Page() { const { t } = useAppLanguage(); function add() { const { t } = useAppLanguage(); } }")).toEqual(["a.tsx:1 in add"]);
    expect(misplacedHooks("b.ts", "function downloadText() { const { t } = useAppLanguage(); }")).toHaveLength(1);
    expect(misplacedHooks("c.tsx", "const Row = memo(() => { useAppLanguage(); }); function useLabel() { useAppLanguage(); }")).toEqual([]);
  });

  it("is only ever called from a component or another hook", () => {
    const misplaced = sourceFiles("src").flatMap((path) => {
      const source = readFileSync(path, "utf8");
      return source.includes("useAppLanguage(") ? misplacedHooks(path, source) : [];
    });
    expect(misplaced).toEqual([]);
  });
});
