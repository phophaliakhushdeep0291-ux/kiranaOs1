/**
 * The release this page belongs to: a commit sha, or a UTC timestamp for a local
 * build. vite.config.ts writes it into index.html, and only there and in sw.js.
 *
 * Never compile it into the app. Inside a chunk it renames that chunk, then every
 * chunk importing it, so each release made a shop download files whose code had
 * not changed, and moved the offline size by a few hundred bytes at random.
 */
export function buildId(): string {
  const stamp = typeof document === "undefined" ? null : document.querySelector('meta[name="artha-build"]');
  return stamp?.getAttribute("content") || "dev";
}
