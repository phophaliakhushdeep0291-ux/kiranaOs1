/**
 * Files that still set text, or an icon, too faint for WCAG AA — and how many times.
 *
 * It works like i18n-hardcoded-allowlist.ts: the count is a ceiling, never a pass. A
 * file not listed may have none, a listed file may have no more than its number, and
 * a number left above the real one fails too, so it can only go down.
 *
 * It starts empty: the 910 found when this was written were all fixed. Add to it only
 * for a case the scanner reads wrongly, and say in a comment what was measured instead.
 */
export const LOW_CONTRAST_ALLOWLIST: Record<string, number> = {};
