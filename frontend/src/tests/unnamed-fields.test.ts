import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Input } from "@/components/ui/input";
import { Field, Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { collectSourceFiles, toPosixPath } from "./i18n-hardcoded-strings";
import { findUnnamedFields } from "./unnamed-fields";

/**
 * Hundreds of boxes in this app once had a caption drawn beside them and nothing
 * linking the two, so a screen reader announced "edit text, blank" down a whole form.
 * Nobody saw it, because on the screen it looked right. This reads every form and
 * fails on a box that nothing names. There is no allowlist: the count is zero.
 */
const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const problems = (jsx: string, before = "") =>
  findUnnamedFields(`import { Field, Label } from "@/components/ui/label";\n${before}\nexport function Page() { return <main>${jsx}</main>; }`)
    .map((finding) => `${finding.tag}: ${finding.problem}`);

describe("form field names", () => {
  const files = collectSourceFiles(sourceRoot, ["features", "components", "app"]).filter((file) => !toPosixPath(sourceRoot, file).startsWith("components/ui/"));
  const sources = files.map((file) => ({ path: toPosixPath(sourceRoot, file), code: readFileSync(file, "utf8") }));
  // Read here, not in the test: parsing every screen on a busy machine can outlast one test's time limit.
  const offenders = sources.flatMap(({ path, code }) => findUnnamedFields(code, path).map(({ line, tag, problem }) => `${path}:${line} <${tag}> ${problem}`));

  it("scans a plausible number of forms", () => {
    expect(files.length).toBeGreaterThan(200);
    expect(sources.reduce((sum, { code }) => sum + (code.match(/<(Input|Textarea|SelectTrigger|Switch|input|select|textarea)\b/g)?.length ?? 0), 0)).toBeGreaterThan(500);
  });

  it("finds no box that a screen reader would announce without a name", () => {
    expect(offenders, "Swap the <div> around the caption and its box for Field from components/ui/label.").toEqual([]);
  });
});

describe("the scanner itself", () => {
  it("catches a caption that is only drawn beside its box", () => {
    expect(problems(`<div><Label>Name</Label><Input /></div>`)).toEqual([
      expect.stringMatching(/^Input: nothing names it/),
      expect.stringMatching(/^Label: this caption points at nothing/),
    ]);
  });

  it.each(["Input", "Textarea", "SelectTrigger", "Switch", "Checkbox", "input", "textarea", "select"])("catches a bare %s", (tag) => {
    expect(problems(`<${tag} />`)).toHaveLength(1);
  });

  it("does not take a placeholder for a name", () => {
    expect(problems(`<Input placeholder="Search" />`)).toHaveLength(1);
  });

  it.each([
    ["Field", `<Field><Label>Name</Label><Input /></Field>`],
    ["its own aria-label", `<Input aria-label="Name" />`],
    ["aria-labelledby", `<p id="n">Name</p><Input aria-labelledby="n" />`],
    ["a matching htmlFor", `<Label htmlFor="n">Name</Label><Input id="n" />`],
    ["a label around it", `<label>Name <select /></label>`],
    ["nothing, because nobody meets it", `<input type="hidden" /><input type="file" className="hidden" />`],
  ])("accepts a box named by %s", (_by, jsx) => {
    expect(problems(jsx)).toEqual([]);
  });

  it("catches an id that no label points at", () => {
    expect(problems(`<Label htmlFor="name">Name</Label><Input id="nmae" />`)).toHaveLength(1);
  });

  it("catches what a Field cannot link", () => {
    expect(problems(`<Field><Label>Size</Label><select /></Field>`)).toEqual([expect.stringContaining("wrap this one in a <label>")]);
    expect(problems(`<Field><Label>From and to</Label><Input /><Input /></Field>`)).toEqual([expect.stringContaining("second box in one Field")]);
    expect(problems(`<Field><Label>Hide stock <Checkbox /></Label></Field>`)).toEqual([expect.stringContaining("Field only reaches the shared")]);
    expect(problems(`<Field><p>Name</p><Input /></Field>`)).toEqual([expect.stringContaining("no Label inside")]);
  });

  it("reads a local wrapper instead of trusting its name", () => {
    const drawn = `function Fld({ label, children }) { return <div><p>{label}</p>{children}</div>; }`;
    const linked = `function Fld({ label, children }) { return <label><span>{label}</span>{children}</label>; }`;
    expect(problems(`<Fld label="Name"><Input /></Fld>`, drawn)).toHaveLength(1);
    expect(problems(`<Fld label="Name"><Input /></Fld>`, linked)).toEqual([]);
  });
});

describe("Field", () => {
  const target = (html: string) => html.match(/<label[^>]* for="([^"]+)"/)?.[1];

  it.each([["Input", Input], ["Textarea", Textarea], ["Switch", Switch]] as const)("points its Label at the %s inside", (_name, Box) => {
    const html = renderToStaticMarkup(h(Field, null, h(Label, null, "Name"), h(Box as typeof Input)));
    expect(target(html)).toBeTruthy();
    expect(html).toContain(` id="${target(html)}"`);
  });

  it("gives every Field its own id, and leaves a box alone when it names itself", () => {
    const pair = (key: string) => h(Field, { key }, h(Label, null, key), h(Input));
    const ids = [...renderToStaticMarkup(h("form", null, pair("a"), pair("b"))).matchAll(/<input[^>]* id="([^"]+)"/g)].map(([, id]) => id);
    expect(new Set(ids).size).toBe(2);
    const second = renderToStaticMarkup(h(Field, null, h(Label, null, "Amount"), h(Input), h(Input, { "aria-label": "Note" })));
    expect(second.match(/<input[^>]* id=/g)).toHaveLength(1);
  });

  it("keeps an id written by hand, so scripts and password managers still find it", () => {
    expect(renderToStaticMarkup(h(Input, { id: "mobile" }))).toContain('id="mobile"');
    expect(renderToStaticMarkup(h(Label, { htmlFor: "mobile" }, "Mobile"))).toContain('for="mobile"');
  });
});
