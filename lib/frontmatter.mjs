// Minimal frontmatter reader for application packages ("---\nkey: value\n---").
// Returns all keys as an object, or null when the text has no frontmatter.
// (Previously hand-rolled twice, in dashboard.mjs and closed-check.mjs.)

// The cover-letter delimiters buildApplication writes and the dashboard parses.
// Here, not in application.mjs, so the dashboard can import them without
// loading the skills profile.
export const COVER_START = "<!--cover:start-->";
export const COVER_END = "<!--cover:end-->";
// The zero-width space buildApplication puts after the #s of a heading-like
// line inside the letter (and the dashboard's "Copy letter" strips). Named so
// no file has to hold the invisible character literally.
export const ZWSP = "​";

// Frontmatter is line-based: a value with a newline would break parsing or
// inject a fake key. Every value written goes through this at the boundary.
export function fmValue(v) {
  return String(v ?? "").replace(/\s+/g, " ").trim();
}

export function parseFrontmatter(md) {
  const block = frontmatterOf(md)?.block;
  if (!block) return null;
  const fm = {};
  for (const line of block.split("\n")) {   // the "---" fences hold no ":" and are skipped with the other non-keys
    const i = line.indexOf(":");
    if (i === -1) continue;
    fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return fm;
}

// A package's text with LF line ends and its frontmatter block ("---\n…\n---"),
// or null without one — for the reader above and the writers that add a line to
// it. LF: CRLF (edited on Windows / some editors) would otherwise miss the block
// entirely or leave a trailing \r on every value.
export function frontmatterOf(text) {
  const md = String(text || "").replace(/\r\n/g, "\n");
  const block = md.match(/^---\n[\s\S]*?\n---/)?.[0];
  return block ? { md, block } : null;
}

// `md` with `line` added as the frontmatter's last line. A function replacer:
// a $' or $& in the line (a board url) must not expand.
export const addFrontmatterLine = (md, line) => md.replace(/\n---/, () => `\n${line}\n---`);

// An alt_links value ("source|url, source|url", written by lib/application.mjs)
// → [{ source, url }]. Split only before the next "source|", so a comma inside a
// url survives. A pair with no "|" (hand-edited) has a null source.
export function parseAltLinks(value) {
  return String(value || "").split(/,\s*(?=[a-z]+\|)/).map((s) => s.trim()).filter(Boolean).map((pair) => {
    const sep = pair.indexOf("|");
    return { source: sep === -1 ? null : pair.slice(0, sep), url: pair.slice(sep + 1).trim() };
  });
}

// What the keyword gate matched, as the lines a package and an inbox draft both
// carry; an empty list reads "—", not a bare key.
export function scoreFields(scored) {
  return `matched_role: ${fmValue(scored.matchedRole) || "—"}
matched_skills: ${fmValue(scored.matchedSkills.join(", ")) || "—"}
penalties: ${fmValue(scored.penalties.join(", ")) || "—"}`;
}
