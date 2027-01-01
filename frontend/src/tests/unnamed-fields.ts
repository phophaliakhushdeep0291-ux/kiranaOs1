import { createRequire } from "node:module";
import type tsModule from "typescript";

/**
 * Finds form boxes that a screen reader would announce without a name.
 *
 * A caption drawn beside a box looks like a label and is not one: unless something
 * links the two, the box is read out as "edit text, blank". This reads the JSX and
 * asks, for every box, what names it:
 *
 *   - its own `aria-label` or `aria-labelledby`, or a `htmlFor` in the same file
 *     that points at its `id`
 *   - a `<label>` wrapped around it
 *   - the shared `Field` (components/ui/label), which links the `Label` inside it
 *   - a wrapper such as `Fld`. A wrapper declared in the same file is read rather
 *     than trusted: several once drew a caption and linked nothing
 *
 * A placeholder does not count. It disappears on the first keystroke, and half of
 * them are examples ("0", "optional") rather than names.
 *
 * It reads one file at a time, so it cannot follow a box into another module. `axe`
 * and the browser's own accessibility tree are the check for that.
 */

export interface UnnamedField {
  line: number;
  /** The element as written, e.g. `Input`. */
  tag: string;
  /** What is wrong, in the words of the fix. */
  problem: string;
}

// typescript is CommonJS; a default import of it breaks under the vitest runner.
const ts = createRequire(import.meta.url)("typescript") as typeof tsModule;

type Node = tsModule.Node;
type Element = tsModule.JsxElement | tsModule.JsxSelfClosingElement;
/** "shared" boxes take the id a `Field` hands down; "plain" HTML ones cannot. */
type Kind = "shared" | "plain";

const BOXES: Record<string, Kind> = {
  Input: "shared", Textarea: "shared", SelectTrigger: "shared", Switch: "shared",
  Checkbox: "plain", input: "plain", textarea: "plain", select: "plain",
};
const NOT_A_FIELD = /^(hidden|submit|button|reset|image)$/;
/** Wrappers from other modules that name the first box inside them. */
const IMPORTED_WRAPPERS = new Set(["Fld", "RowToggle"]);

export function findUnnamedFields(code: string, fileName = "file.tsx"): UnnamedField[] {
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const isElement = (node: Node): node is Element => ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node);
  const opening = (element: Element) => (ts.isJsxElement(element) ? element.openingElement : element);
  const tagOf = (element: Element) => opening(element).tagName.getText(source);
  const attribute = (element: Element, name: string): string | undefined => {
    for (const property of opening(element).attributes.properties) {
      if (ts.isJsxAttribute(property) && property.name.getText(source) === name) {
        return (property.initializer?.getText(source) ?? "").replace(/^\{\s*|\s*\}$/g, "").replace(/^'|'$/g, '"');
      }
    }
    return undefined;
  };
  const walk = (node: Node, visit: (node: Node) => void) => {
    visit(node);
    ts.forEachChild(node, (child) => walk(child, visit));
  };
  const elementsIn = (node: Node, test: (element: Element) => boolean) => {
    const found: Element[] = [];
    walk(node, (child) => { if (isElement(child) && test(child)) found.push(child); });
    return found;
  };
  const functionAround = (node: Node): tsModule.SignatureDeclaration | undefined => {
    for (let at = node.parent; at; at = at.parent) if (ts.isFunctionLike(at)) return at;
    return undefined;
  };
  const componentName = (node?: tsModule.SignatureDeclaration) => {
    const name = node && (node.name ?? (ts.isVariableDeclaration(node.parent) ? node.parent.name : undefined));
    return name && /^[A-Z]/.test(name.getText(source)) ? name.getText(source) : undefined;
  };

  const htmlFors = new Set<string>();
  const labelledBy = new Set<string>();
  const imported = new Set<string>();
  let sharedField = false;
  walk(source, (node) => {
    if (isElement(node)) {
      const target = attribute(node, "htmlFor");
      if (target) htmlFors.add(target);
      const caption = attribute(node, "aria-labelledby");
      if (caption) labelledBy.add(caption);
    }
    if (ts.isImportDeclaration(node)) {
      for (const item of node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings) ? node.importClause.namedBindings.elements : []) {
        imported.add(item.name.text);
        if (item.name.text === "Field" && /\/ui\/label["']$/.test(node.moduleSpecifier.getText(source))) sharedField = true;
      }
    }
  });
  const isField = (element: Element) => sharedField && tagOf(element) === "Field";
  const inField = (element: Element) => {
    for (let at: Node | undefined = element.parent; at; at = at.parent) if (isElement(at) && isField(at)) return true;
    return false;
  };
  const namesItself = (element: Element) => attribute(element, "aria-label") !== undefined || attribute(element, "aria-labelledby") !== undefined;

  // A wrapper declared here names what it is given when its `children` sit inside a
  // <label> or a Field, or when it sets aria-labelledby on the box after mounting.
  const wrappers = new Set([...IMPORTED_WRAPPERS].filter((name) => imported.has(name)));
  walk(source, (node) => {
    if (!ts.isJsxExpression(node) || node.expression?.getText(source) !== "children") return;
    const owner = functionAround(node);
    const name = componentName(owner);
    if (!owner || !name) return;
    let named = owner.getText(source).includes('setAttribute("aria-labelledby"');
    for (let at: Node | undefined = node.parent; at && at !== owner; at = at.parent) {
      if (isElement(at) && (tagOf(at) === "label" || isField(at))) named = true;
    }
    if (named) wrappers.add(name);
  });

  /** Spreading its own parameters means the caller names it, and the caller is checked. */
  const takesCallersProps = (element: Element) => {
    const parameters = functionAround(element)?.parameters ?? [];
    const own = new Set<string>();
    for (const parameter of parameters) {
      if (ts.isIdentifier(parameter.name)) own.add(parameter.name.text);
      else parameter.name.elements.forEach((item) => { if (ts.isBindingElement(item) && item.dotDotDotToken) own.add(item.name.getText(source)); });
    }
    return opening(element).attributes.properties.some((property) => ts.isJsxSpreadAttribute(property) && own.has(property.expression.getText(source)));
  };

  // A small component whose whole output is one box is that box, wherever it is used.
  const boxes = new Map<string, Kind>(Object.entries(BOXES));
  const definitions = new Set<Element>();
  walk(source, (node) => {
    if (!isElement(node) || !(tagOf(node) in BOXES) || namesItself(node) || takesCallersProps(node)) return;
    const name = componentName(functionAround(node));
    let at: Node = node.parent;
    while (ts.isParenthesizedExpression(at)) at = at.parent;
    if (!name || !(ts.isReturnStatement(at) || ts.isArrowFunction(at))) return;
    boxes.set(name, BOXES[tagOf(node)]);
    definitions.add(node);
  });

  const isBox = (element: Element) => {
    if (!boxes.has(tagOf(element))) return false;
    const type = (attribute(element, "type") ?? "").replace(/"/g, "");
    if (NOT_A_FIELD.test(type) || attribute(element, "aria-hidden") !== undefined) return false;
    // `hidden` is display:none, so nothing announces it: a button opens it instead.
    return !/(^|[\s"`])hidden(?=$|[\s"`])/.test(attribute(element, "className") ?? "");
  };
  /** Two branches of one condition are never on screen together. */
  const exclusive = (a: Node, b: Node) => {
    for (let at: Node = a; at.parent; at = at.parent) {
      const parent = at.parent;
      if (!ts.isConditionalExpression(parent) || parent.condition === at) continue;
      const other = parent.whenTrue === at ? parent.whenFalse : parent.whenTrue;
      if (b.pos >= other.pos && b.end <= other.end) return true;
    }
    return false;
  };
  const isFirstIn = (box: Element, scope: Element, competes: (other: Element) => boolean) =>
    !elementsIn(scope, (other) => other !== scope && other.pos < box.pos && competes(other)).some((other) => !exclusive(box, other));

  const findings: UnnamedField[] = [];
  const report = (element: Element, problem: string) => findings.push({
    line: source.getLineAndCharacterOfPosition(element.getStart(source)).line + 1,
    tag: tagOf(element),
    problem,
  });

  for (const box of elementsIn(source, isBox)) {
    if (namesItself(box) || definitions.has(box) || takesCallersProps(box)) continue;
    const id = attribute(box, "id");
    if (id && htmlFors.has(id)) continue;

    let problem = "nothing names it: put it in a Field with its Label, or give it an aria-label";
    for (let at: Node | undefined = box.parent; at; at = at.parent) {
      if (!isElement(at)) continue;
      const tag = tagOf(at);
      if (isField(at)) {
        if (boxes.get(tagOf(box)) === "plain") problem = "Field only reaches the shared Input, Textarea, SelectTrigger and Switch: wrap this one in a <label>";
        else if (!elementsIn(at, (child) => tagOf(child) === "Label").length) problem = "the Field around it has no Label inside";
        else if (!isFirstIn(box, at, (other) => isBox(other) && boxes.get(tagOf(other)) === "shared" && !namesItself(other))) problem = "second box in one Field: give it an aria-label";
        else problem = "";
        break;
      }
      // Inside a Field the shared Label points at the Field's box, which beats wrapping this one.
      if (tag === "Label" && inField(at)) continue;
      if (tag === "label" || tag === "Label" || wrappers.has(tag)) {
        problem = isFirstIn(box, at, (other) => isBox(other) || /^(button|Button)$/.test(tagOf(other))) ? "" : `second control in one ${tag}: give it an aria-label`;
        break;
      }
    }
    if (problem) report(box, problem);
  }

  // The same mistake seen from the other side, which also catches a box that lives in
  // another component: a caption written as a Label that points at nothing.
  for (const label of elementsIn(source, (element) => /^[Ll]abel$/.test(tagOf(element)))) {
    if (attribute(label, "htmlFor") !== undefined || labelledBy.has(attribute(label, "id") ?? "") || takesCallersProps(label)) continue;
    let linked = tagOf(label) === "label" && ts.isJsxElement(label) && elementsIn(label, (child) => child !== label && /^[A-Z]|^(input|select|textarea|button)$/.test(tagOf(child))).length > 0;
    linked ||= code.slice(label.pos, label.end).includes("{children}") || elementsIn(label, isBox).length > 0;
    for (let at: Node | undefined = label.parent; at && !linked; at = at.parent) linked = isElement(at) && isField(at);
    if (!linked) report(label, "this caption points at nothing: use Field around it and its box, or a <p> if it heads a section");
  }
  return findings.sort((a, b) => a.line - b.line);
}
