import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";

/**
 * Finds text that is too faint to read, by working out what is painted behind it.
 *
 * WCAG 2.2 level AA asks for 4.5:1 on ordinary text and 3:1 on large text and on
 * icons that carry meaning. A list of "bad greys" cannot check that, because the
 * same grey is right on the dark dashboard hero and wrong on a white card. So this
 * reads the JSX: for every text colour it looks for the background on the same
 * element, then on the elements around it, and measures the pair.
 *
 * It is deliberately conservative, for the reason the i18n scanner is: a finding
 * nobody can act on teaches people to pad the allowlist. Where a background is
 * conditional it takes the kindest candidate, and `axe` in a real browser is the
 * check for what only exists at runtime.
 */

export interface LowContrastText {
  line: number;
  /** The utility as written, e.g. `text-[#94a3b8]`. */
  className: string;
  foreground: string;
  background: string;
  ratio: number;
  required: number;
  kind: "text" | "large-text" | "icon";
  /** Offset of the utility in the source, so a fix can be applied exactly. */
  start: number;
}

export const AA_TEXT = 4.5;
export const AA_LARGE_TEXT_OR_ICON = 3;

type Rgb = [number, number, number];

// ── colour arithmetic ───────────────────────────────────────────────────────

export function parseHex(hex: string): Rgb | null {
  const value = hex.replace("#", "");
  const full = value.length === 3 || value.length === 4 ? [...value].map((c) => c + c).join("") : value;
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(full)) return null;
  return [0, 2, 4].map((at) => Number.parseInt(full.slice(at, at + 2), 16)) as Rgb;
}

const toHex = (rgb: Rgb) => `#${rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("")}`;

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((value) => {
    const v = value / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const mix = (over: Rgb, under: Rgb, alpha: number) => over.map((v, i) => v * alpha + under[i] * (1 - alpha)) as Rgb;

function hslToRgb(h: number, s: number, l: number): Rgb {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    return 255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return [channel(0), channel(8), channel(4)];
}

function oklchToRgb(l: number, c: number, h: number): Rgb {
  const [a, b] = [c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)];
  const L = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const M = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const S = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  ];
  return linear.map((v) => {
    const clipped = Math.min(1, Math.max(0, v));
    return 255 * (clipped <= 0.0031308 ? 12.92 * clipped : 1.055 * clipped ** (1 / 2.4) - 0.055);
  }) as Rgb;
}

// ── what a class name paints ────────────────────────────────────────────────

const WHITE: Rgb = [255, 255, 255];

/** Reads every custom property in the light `:root` block and resolves it to a colour. */
export function createPalette(css: string, tailwindTheme: string) {
  const root = /:root\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
  const theme = /@theme inline\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
  const variables = new Map<string, string>();
  for (const block of [tailwindTheme, root, theme]) {
    for (const [, name, value] of block.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(--[\w-]+):\s*([^;]+);/g)) variables.set(name, value.trim());
  }

  const resolve = (raw: string, depth = 0): Rgb | null => {
    if (depth > 8) return null;
    const value = raw.trim();
    if (value.startsWith("#")) return parseHex(value);
    if (value === "white") return WHITE;
    if (value === "black") return [0, 0, 0];
    const reference = /^var\((--[\w-]+)\)$/.exec(value);
    if (reference) return variables.has(reference[1]) ? resolve(variables.get(reference[1])!, depth + 1) : null;
    const wrapped = /^hsl\(var\((--[\w-]+)\)\)$/.exec(value);
    if (wrapped) return variables.has(wrapped[1]) ? resolve(`hsl(${variables.get(wrapped[1])})`, depth + 1) : null;
    const hsl = /^hsl\(\s*([\d.]+)[ ,]+([\d.]+)%[ ,]+([\d.]+)%\s*\)$/.exec(value);
    if (hsl) return hslToRgb(Number(hsl[1]), Number(hsl[2]), Number(hsl[3]));
    const oklch = /^oklch\(\s*([\d.]+)%\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(value);
    if (oklch) return oklchToRgb(Number(oklch[1]) / 100, Number(oklch[2]), Number(oklch[3]));
    const blend = /^color-mix\(in srgb,\s*(.+?)\s+([\d.]+)%,\s*(.+)\)$/.exec(value);
    if (blend) {
      const [over, under] = [resolve(blend[1], depth + 1), resolve(blend[3], depth + 1)];
      return over && under ? mix(over, under, Number(blend[2]) / 100) : null;
    }
    return null;
  };

  /** `[#94a3b8]`, `[var(--brand)]`, `slate-500`, `white`, `muted-foreground`. */
  const named = (name: string): Rgb | null => {
    if (name.startsWith("[")) return resolve(name.slice(1, -1).replace(/^color:/, "").replace(/_/g, " "));
    if (name === "white" || name === "black") return resolve(name);
    return variables.has(`--color-${name}`) ? resolve(variables.get(`--color-${name}`)!) : null;
  };
  return { named, resolve };
}

type Palette = ReturnType<typeof createPalette>;

const require = createRequire(import.meta.url);
export function loadPalette(cssPath = "src/index.css"): Palette {
  return createPalette(readFileSync(cssPath, "utf8"), readFileSync(require.resolve("tailwindcss/theme.css"), "utf8"));
}

interface Utility {
  raw: string;
  variant: string;
  name: string;
  alpha: number;
  start: number;
}

/** Splits `hover:text-[#fff]/80` into its variant, its colour and its opacity. */
function utilities(text: string, offset: number, prefix: string): Utility[] {
  const found: Utility[] = [];
  for (const match of text.matchAll(/[^\s"'`]+/g)) {
    const raw = match[0];
    const parsed = new RegExp(`^((?:[^\\[\\]:]+(?:\\[[^\\]]*\\])?:|\\[[^\\]]*\\]:)*)!?${prefix}-(\\[[^\\]]+\\]|[a-z][\\w-]*?)(?:/(\\d+|\\[[\\d.]+\\]))?!?$`).exec(raw);
    if (!parsed) continue;
    const opacity = parsed[3]?.replace(/[[\]]/g, "");
    const alpha = opacity === undefined ? 1 : parsed[3]!.startsWith("[") ? Number(opacity) : Number(opacity) / 100;
    found.push({ raw, variant: parsed[1].replace(/:$/, ""), name: parsed[2], alpha, start: offset + match.index });
  }
  return found;
}

interface Fragment {
  text: string;
  start: number;
  /** True when it is only applied some of the time: a ternary arm, an `&&`, a lookup. */
  conditional: boolean;
}

function fragmentsOf(node: ts.Node, source: ts.SourceFile, conditional = false, into: Fragment[] = []): Fragment[] {
  if (ts.isStringLiteralLike(node)) into.push({ text: node.text, start: node.getStart(source) + 1, conditional });
  else if (ts.isTemplateExpression(node)) {
    into.push({ text: node.head.text, start: node.head.getStart(source) + 1, conditional });
    for (const span of node.templateSpans) {
      fragmentsOf(span.expression, source, conditional, into);
      into.push({ text: span.literal.text, start: span.literal.getStart(source) + 1, conditional });
    }
  } else if (ts.isConditionalExpression(node)) {
    fragmentsOf(node.whenTrue, source, true, into);
    fragmentsOf(node.whenFalse, source, true, into);
  } else if (ts.isBinaryExpression(node)) {
    const guarded = [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind);
    const compares = !guarded && node.operatorToken.kind !== ts.SyntaxKind.PlusToken;
    if (!compares) {
      if (node.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) fragmentsOf(node.left, source, conditional || guarded, into);
      fragmentsOf(node.right, source, conditional || guarded, into);
    }
  } else if (ts.isCallExpression(node)) node.arguments.forEach((argument) => fragmentsOf(argument, source, conditional, into));
  else if (ts.isArrayLiteralExpression(node)) node.elements.forEach((element) => fragmentsOf(element, source, conditional, into));
  else if (ts.isParenthesizedExpression(node) || ts.isJsxExpression(node) || ts.isAsExpression(node)) {
    if (node.expression) fragmentsOf(node.expression, source, conditional, into);
  }
  return into;
}

/** Splits on commas that are not inside brackets. */
function splitArguments(value: string): string[] {
  const parts = [""];
  let depth = 0;
  for (const character of value) {
    depth += character === "(" ? 1 : character === ")" ? -1 : 0;
    if (character === "," && depth === 0) parts.push("");
    else parts[parts.length - 1] += character;
  }
  return parts.map((part) => part.trim());
}

/**
 * The colours a CSS gradient can put behind text. The last layer is the ground; a layer
 * above it that fades to transparent is a glow, laid over that ground at its own strength.
 */
function gradientColours(value: string, palette: Palette): Rgb[] {
  return splitArguments(value.replace(/^\[|\]$/g, "").replace(/_/g, " ")).reduceRight<Rgb[]>((grounds, layer) => {
    const stops: Rgb[] = [];
    for (const argument of splitArguments(layer.replace(/^[\w-]+\(|\)$/g, ""))) {
      const [, stop, position] = /^(.+?)(?:\s+([\d.]+)(?:%|px|rem)?)?$/.exec(argument) ?? [];
      // A stop past the end of the box (`var(--brand) 135%`) is never reached.
      if (!stop || Number(position ?? 0) > 100) continue;
      const faded = /^color-mix\(in srgb,\s*(.+)\s+([\d.]+)%,\s*transparent\)$/.exec(stop);
      const colour = palette.resolve(faded ? faded[1] : stop);
      if (!colour) continue;
      const alpha = faded ? Number(faded[2]) / 100 : /^#[0-9a-f]{8}$/i.test(stop) ? Number.parseInt(stop.slice(7), 16) / 255 : 1;
      if (alpha === 1) stops.push(colour);
      else stops.push(...(grounds.length ? grounds : [WHITE]).map((ground) => mix(colour, ground, alpha)));
    }
    return layer.includes("transparent") ? [...grounds, ...stops] : stops.length ? stops : grounds;
  }, []);
}

/** Every colour a background class can put behind text. A gradient gives all of its stops. */
function backgroundsIn(text: string, palette: Palette, variant = ""): Rgb[] {
  const colours: Rgb[] = [];
  for (const prefix of ["bg", "from", "via", "to"]) {
    for (const utility of utilities(text, 0, prefix)) {
      if (utility.variant !== variant) continue;
      if (utility.name.includes("gradient(")) {
        colours.push(...gradientColours(utility.name, palette));
        continue;
      }
      // `bg-white/10` is a tint over whatever is underneath, not a background of its own.
      // `bg-black/55` is the dimmer behind a dialog; the dialog paints its own.
      if (utility.alpha < TINT_ALPHA || (utility.name === "black" && utility.alpha < 1)) continue;
      const colour = palette.named(utility.name);
      if (colour) colours.push(utility.alpha < 1 ? mix(colour, WHITE, utility.alpha) : colour);
    }
  }
  return colours;
}

function attributeNamed(element: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  return element.attributes.properties.find(
    (property): property is ts.JsxAttribute => ts.isJsxAttribute(property) && ts.isIdentifier(property.name) && property.name.text === name,
  );
}
const classAttribute = (element: ts.JsxOpeningLikeElement) => attributeNamed(element, "className");

/**
 * The colours of `style={{ background: … }}`: null when there is none, empty when it is
 * worked out at runtime and so cannot be known here. Every arm of a ternary counts.
 */
function inlineBackground(element: ts.JsxOpeningLikeElement, source: ts.SourceFile, palette: Palette): Rgb[] | null {
  const style = attributeNamed(element, "style")?.initializer;
  const object = style && ts.isJsxExpression(style) ? style.expression : undefined;
  if (!object || !ts.isObjectLiteralExpression(object)) return null;
  for (const property of object.properties) {
    if (!ts.isPropertyAssignment(property) || !/^background(?:Color|Image)?$/.test(property.name.getText(source))) continue;
    return fragmentsOf(property.initializer, source).flatMap(({ text }) => {
      if (text.includes("gradient(")) return gradientColours(text, palette);
      const colour = palette.resolve(text);
      return colour ? [colour] : [];
    });
  }
  return null;
}

/** Below this opacity a background shows mostly what is behind it. */
const TINT_ALPHA = 0.5;
/** Lighter than any grey this app uses on a light surface; `#94a3b8` is 0.36, white is 1. */
const PALE_LUMINANCE = 0.55;

const SIZED = /(?:^|\s)text-(?:xs|sm|base|lg|xl|[2-9]xl|\[[\d.]+(?:px|rem|em)\])(?:\s|$)/;
const LARGE_NAMED = /(?:^|\s)text-(?:2xl|3xl|4xl|5xl|6xl|7xl|8xl|9xl)(?:\s|$)/;
const BOLD = /(?:^|\s)font-(?:bold|extrabold|black)(?:\s|$)/;

/** WCAG "large": 24px, or 18.66px when bold. */
function isLarge(text: string): boolean {
  if (LARGE_NAMED.test(text)) return true;
  if (/(?:^|\s)text-xl(?:\s|$)/.test(text) && BOLD.test(text)) return true;
  // Only an unprefixed size counts: `sm:text-[24px]` is not large on a phone.
  const sizes = [...text.matchAll(/(?:^|\s)text-\[([\d.]+)px\]/g)].map((match) => Number(match[1]));
  if (!sizes.length) return false;
  const smallest = Math.min(...sizes);
  return smallest >= 24 || (smallest >= 18.66 && BOLD.test(text));
}

/** The app's page colour, used when nothing in the file says otherwise. */
const PAPER = "var(--background-paper)";

export function findLowContrastText(code: string, palette: Palette, fileName = "component.tsx"): LowContrastText[] {
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, fileName.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.TSX);
  const icons = new Set<string>(["Icon", "svg"]);
  const findings: LowContrastText[] = [];
  const paper = palette.resolve(PAPER) ?? palette.resolve("hsl(var(--background))") ?? WHITE;

  const isIconTag = (name: string) => icons.has(name) || /Icon$/.test(name);
  /** An element that draws an icon and no words. */
  const drawsOnlyIcon = (node: ts.Node): boolean => {
    if (ts.isJsxSelfClosingElement(node)) return isIconTag(node.tagName.getText(source));
    if (ts.isJsxElement(node)) {
      if (node.openingElement.tagName.getText(source) === "svg") return true;
      const children = node.children.filter((child) => !(ts.isJsxText(child) && !child.text.trim()));
      return children.length > 0 && children.every(drawsOnlyIcon);
    }
    if (ts.isJsxExpression(node)) return !node.expression || drawsOnlyIcon(node.expression);
    if (ts.isParenthesizedExpression(node)) return drawsOnlyIcon(node.expression);
    if (ts.isConditionalExpression(node)) return drawsOnlyIcon(node.whenTrue) && drawsOnlyIcon(node.whenFalse);
    return false;
  };

  const openingOf = (node: ts.Node) => (ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null);

  /** The nearest painted background around an element, as a set of alternatives; null when the file shows none. */
  const surroundingBackgrounds = (element: ts.Node): Rgb[][] | null => {
    for (let node = element.parent; node; node = node.parent) {
      if (!ts.isJsxElement(node)) continue;
      const inline = inlineBackground(node.openingElement, source, palette);
      if (inline) return inline.length ? [inline] : null;
      const attribute = classAttribute(node.openingElement);
      const fragments = attribute?.initializer ? fragmentsOf(attribute.initializer, source) : [];
      const alternatives = fragments.map((fragment) => ({ ...fragment, colours: backgroundsIn(fragment.text, palette) })).filter((entry) => entry.colours.length);
      if (!alternatives.length) {
        // A menu or dialog floats on a surface of its own, whatever it was opened from.
        if (/Content$/.test(node.openingElement.tagName.getText(source))) return null;
        continue;
      }
      const fixed = alternatives.filter((entry) => !entry.conditional);
      return fixed.length ? [fixed.flatMap((entry) => entry.colours)] : alternatives.map((entry) => entry.colours);
    }
    return null;
  };

  /** Type size is inherited, so a coloured word inside a heading is heading-sized. */
  const inheritedSize = (element: ts.Node): string => {
    for (let node = element.parent; node; node = node.parent) {
      const attribute = ts.isJsxElement(node) ? classAttribute(node.openingElement) : undefined;
      const text = attribute?.initializer ? fragmentsOf(attribute.initializer, source).map((fragment) => fragment.text).join(" ") : "";
      if (SIZED.test(text)) return text;
    }
    return "";
  };

  const measure = (fragments: Fragment[], element: ts.Node | null, name = "") => {
    const fixed = fragments.filter((fragment) => !fragment.conditional).map((fragment) => fragment.text).join(" ");
    const sizedHere = fragments.some((fragment) => SIZED.test(fragment.text));
    const inherited = !sizedHere && element ? inheritedSize(element) : "";
    const icon = element ? drawsOnlyIcon(element) : /icon/i.test(name);
    const opening = element && openingOf(element);
    const inline = opening ? inlineBackground(opening, source, palette) : null;
    for (const fragment of fragments) {
      for (const utility of utilities(fragment.text, fragment.start, "text")) {
        const steps = utility.variant.split(":").filter(Boolean);
        // A disabled control is exempt, and the dark palette is not switched on.
        // `group-[.destructive]:` restyles a child for a parent this file does not paint.
        if (steps.some((step) => /disabled|^dark$|^group-\[/.test(step))) continue;
        const colour = palette.named(utility.name);
        if (!colour) continue;
        const state = steps.filter((step) => step !== "placeholder").join(":");
        const own = inline ?? [
          backgroundsIn(fragment.text, palette, state),
          state ? backgroundsIn(fragment.text, palette) : [],
          backgroundsIn(fixed, palette, state),
          backgroundsIn(fixed, palette),
        ].find((colours) => colours.length);
        const around = own?.length ? [own] : element && !own ? surroundingBackgrounds(element) : null;
        // Nobody sets white text on a white page. Pale text with no background in this
        // file is sitting on a dark surface painted elsewhere — a parent component, or a
        // class in index.css — so there is nothing here to measure honestly.
        if (!around && luminance(colour) > PALE_LUMINANCE) continue;
        const alternatives = around ?? [[paper]];
        // Every stop of a gradient must pass; of several conditional grounds, one must.
        const worstOf = (colours: Rgb[]) =>
          colours
            .map((ground) => ({ ground, ratio: contrastRatio(utility.alpha < 1 ? mix(colour, ground, utility.alpha) : colour, ground) }))
            .reduce((worst, entry) => (entry.ratio < worst.ratio ? entry : worst));
        const best = alternatives.map(worstOf).reduce((kindest, entry) => (entry.ratio > kindest.ratio ? entry : kindest));
        const sizing = `${fixed} ${fragment.text} ${inherited}`;
        const kind = icon ? "icon" : isLarge(sizing) && !steps.includes("placeholder") ? "large-text" : "text";
        const required = kind === "text" ? AA_TEXT : AA_LARGE_TEXT_OR_ICON;
        if (Math.round(best.ratio * 100) / 100 >= required) continue;
        findings.push({
          line: source.getLineAndCharacterOfPosition(utility.start).line + 1,
          className: utility.raw,
          foreground: toHex(colour),
          background: toHex(best.ground),
          ratio: Math.round(best.ratio * 100) / 100,
          required,
          kind,
          start: utility.start,
        });
      }
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      const bindings = node.importClause?.namedBindings;
      if ((node.moduleSpecifier as ts.StringLiteral).text === "lucide-react" && bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) icons.add(element.name.text);
      }
      return;
    }
    const opening = openingOf(node);
    const attribute = opening && classAttribute(opening);
    if (attribute?.initializer) measure(fragmentsOf(attribute.initializer, source), node);
    // Class strings kept in a constant, a lookup or a helper are painted just the same.
    if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node))) {
      const inside = nameAround(node);
      if (inside === "className") return;
      if (/(?:^|[\s:"'`])!?text-/.test(node.getText(source))) measure(fragmentsOf(node, source), null, inside ?? "");
      return;
    }
    ts.forEachChild(node, visit);
  };
  /**
   * The prop or key a string is given to: `className` strings were already read with
   * their element, and an `iconClass` paints an icon rather than words.
   */
  const nameAround = (node: ts.Node): string | null => {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isJsxAttribute(parent) || ts.isPropertyAssignment(parent)) return parent.name.getText(source);
      if (ts.isJsxElement(parent) || ts.isJsxSelfClosingElement(parent) || ts.isStatement(parent)) return null;
    }
    return null;
  };
  visit(source);
  return findings.sort((a, b) => a.start - b.start);
}
