// A stated salary against the market: "below market ($3000–5000)" on a card and
// in the Telegram message. The market range is the last row of a CSV named in
// jobs.config.json (`market.csv`) — the owner's weekly salary snapshot. The file
// is optional and local: without it, or with a row that cannot be read, there is
// no label anywhere and nothing is reported.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { monthlyUsd } from "./salary.mjs";

// → { lo, hi, date, label } or null. Columns are found by header name, so the
// snapshot may gain or reorder columns. Never throws.
export function readMarket(config, baseDir) {
  const m = config?.market;
  if (typeof m?.csv !== "string" || !m.csv.trim()) return null;
  let lines;
  try {
    lines = readFileSync(resolve(baseDir, m.csv), "utf8").split(/\r?\n/).filter((l) => l.trim());
  } catch {
    return null;
  }
  if (lines.length < 2) return null;
  const cols = lines[0].split(",").map((c) => c.trim());
  const row = lines[lines.length - 1].split(",").map((c) => c.trim());
  const cell = (name) => row[cols.indexOf(name)];
  const amount = (name) => (/^\d+$/.test(cell(name) ?? "") ? Number(cell(name)) : NaN);
  const lo = amount("median_low"), hi = amount("median_high");
  if (!(lo > 0) || !(hi >= lo)) return null;
  return { lo, hi, date: cell("date") ?? "", label: typeof m.label === "string" ? m.label.trim() : "" };
}

// → { verdict: "below" | "within" | "above", text, title } or null when there is
// no market range or the salary is not a plain monthly USD figure. A range that
// overlaps the market is within it; a ceiling has no floor, so it is never above,
// and a floor ("from $2,500") has no top, so it is never below.
export function marketNote(salary, market) {
  if (!market) return null;
  const pay = monthlyUsd(salary);
  if (!pay) return null;
  const verdict = pay.hi != null && pay.hi < market.lo ? "below" : pay.lo != null && pay.lo > market.hi ? "above" : "within";
  return {
    verdict,
    text: `${verdict} market ($${market.lo}–${market.hi})`,
    title: [market.label, market.date].filter(Boolean).join(", "),
  };
}
