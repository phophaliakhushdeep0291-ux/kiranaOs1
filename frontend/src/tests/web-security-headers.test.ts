import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

interface HeaderRule { source: string; headers: { key: string; value: string }[] }
const config = JSON.parse(read("vercel.json")) as { headers?: HeaderRule[]; rewrites: { source: string; destination: string }[] };
const everywhere = new Map(config.headers?.find((rule) => rule.source === "/(.*)")?.headers.map(({ key, value }) => [key.toLowerCase(), value]));
const policy = new Map((everywhere.get("content-security-policy") ?? "").split(";").map((part) => {
  const [name, ...sources] = part.trim().split(/\s+/);
  return [name, sources] as const;
}));

describe("security headers on the web app", () => {
  it("stops other sites from framing the till and browsers from guessing file types", () => {
    expect(everywhere.get("x-frame-options")).toBe("DENY");
    expect(everywhere.get("x-content-type-options")).toBe("nosniff");
    expect(everywhere.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  });

  it("keeps the camera, microphone and location for the app itself", () => {
    const permissions = everywhere.get("permissions-policy");
    for (const feature of ["camera", "microphone", "geolocation"]) expect(permissions).toContain(`${feature}=(self)`);
  });

  it("blocks what the policy does not list, rather than only reporting it", () => {
    expect(policy.size).toBeGreaterThan(5);
    expect(everywhere.has("content-security-policy-report-only")).toBe(false);
  });

  it("has no script written into markup, which the policy would silently drop", () => {
    // Windows this app opens inherit the policy, so this covers printed pages too:
    // use writeAndPrint or connectPrintButton from @/lib/print-page instead.
    const files = (dir: string): string[] => readdirSync(new URL(`../../${dir}`, import.meta.url), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? (entry.name === "tests" ? [] : files(`${dir}/${entry.name}`)) : /\.(tsx?|html)$/.test(entry.name) ? [`${dir}/${entry.name}`] : []);
    // React's onClick={…} is not markup; onclick="…" and a <script> in a string are.
    const inMarkup = /<script[\s>]|[\s'"`]on[a-z]+=\\?["']/;
    const offenders = [...files("src"), ...files("public")].filter((file) => inMarkup.test(read(file)));
    // The receipt saved to disk opens outside the app, where no policy applies.
    expect(offenders).toEqual(["src/features/core/settings/pages/PrinterSettingsPage.tsx"]);
    expect(read("index.html").replace(/<!--[\s\S]*?-->/g, "")).not.toMatch(/<[a-z][^>]*\son[a-z]+=/);
  });

  it("lets a stored PDF open in its preview window", () => {
    expect(read("src/features/core/settings/document-preview.ts")).toContain('"iframe"');
    expect(policy.get("frame-src")).toContain("data:");
  });

  it("serves the same headers when the built app is checked on this computer", () => {
    expect(read("vite.config.ts")).toContain("headers: websiteHeaders()");
  });

  it("stops a website build whose server the policy would block", () => {
    const result = spawnSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--config", "vite.config.ts"], {
      cwd: new URL("../..", import.meta.url), encoding: "utf8", timeout: 20_000, env: { ...process.env, VERCEL: "1", VITE_API_BASE_URL: "https://new-server.example.com/api" },
    });
    expect(result.stderr).toContain("does not allow the API at https://new-server.example.com");
  });

  it("does not allow arbitrary scripts, or connections to just any site", () => {
    for (const unsafe of ["'unsafe-inline'", "'unsafe-eval'", "*", "https:", "data:", "blob:"]) {
      expect(policy.get("script-src")).not.toContain(unsafe);
    }
    for (const wide of ["*", "https:", "http:"]) expect(policy.get("connect-src")).not.toContain(wide);
    expect(policy.get("object-src")).toEqual(["'none'"]);
    expect(policy.get("base-uri")).toEqual(["'self'"]);
  });

  it("knows the start-up scripts written into index.html by their exact text", () => {
    const inline = [...read("index.html").matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(inline.length).toBeGreaterThan(0);
    // Editing one of those scripts changes its fingerprint; put the new one in vercel.json.
    expect(policy.get("script-src")?.filter((source) => source.startsWith("'sha256-")).sort())
      .toEqual(inline.map(([, text]) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`).sort());
  });

  it("covers the outside services the code uses", () => {
    expect(read("src/features/core/auth/GoogleSignInButton.tsx")).toContain("https://accounts.google.com/gsi/client");
    expect(policy.get("script-src")).toContain("https://accounts.google.com/gsi/client");
    expect(policy.get("frame-src")).toContain("https://accounts.google.com/gsi/");
    expect(read("src/lib/razorpay-checkout-loader.ts")).toContain("https://checkout.razorpay.com");
    for (const kind of ["script-src", "frame-src", "connect-src"]) expect(policy.get(kind)).toContain("https://*.razorpay.com");
    // The receipt printer, scanner and weighing scale helper on the same computer.
    expect(read("src/features/core/hardware/local-hardware-bridge.ts")).toContain("http://127.0.0.1:17873");
    for (const host of ["http://127.0.0.1:*", "http://localhost:*"]) expect(policy.get("connect-src")).toContain(host);
  });

  it("still serves the app for every address", () => {
    expect(config.rewrites).toEqual([{ source: "/:path*", destination: "/index.html" }]);
  });
});
