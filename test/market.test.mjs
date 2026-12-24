import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monthlyUsd, extractSalary } from "../lib/salary.mjs";
import { readMarket, marketNote } from "../lib/market.mjs";

test("monthlyUsd: a monthly USD salary gives its bounds, anything else gives null", () => {
  const rows = [
    ["$1800–2200", { lo: 1800, hi: 2200 }],
    ["$3,800 – $6,400 USD / month", { lo: 3800, hi: 6400 }],
    ["$3 000 – $5 000", { lo: 3000, hi: 5000 }],
    ["$3k–5k", { lo: 3000, hi: 5000 }],
    ["3000-5000 USD", { lo: 3000, hi: 5000 }],
    ["$2800–3500,", { lo: 2800, hi: 3500 }],
    ["up to $4,000", { lo: null, hi: 4000 }],
    ["до $2000,", { lo: null, hi: 2000 }],
    ["$4,000/month", { lo: 4000, hi: 4000 }],
    ["$30 - $80/hour", null],
    ["$55-57/hr", null],
    ["up to $40", null],
    ["Up to $300", null],   // a perk ("up to $300/year for English classes"), stored before the period was kept
    ["up to $900", null],
    ["from 2500 USD", { lo: 2500, hi: null }],
    ["від $6000", { lo: 6000, hi: null }],
    ["$300-400 per day", null],
    ["$1,500 – $2,000 per week", null],
    ["$12,000 - $18,000 на рік", null],
    ["$20,000 - $30,000", null],
    ["€85K - €110K", null],
    ["$85k–110k", null],
    ["40000–60000 UAH", null],
    ["", null],
  ];
  for (const [salary, want] of rows) assert.deepEqual(monthlyUsd(salary), want, salary);
});

// What the posting says must reach the verdict: a period, a decimal part or a
// "from" that extractSalary() dropped turned into a wrong label (the branch review).
test("a posting's salary text never gets a label it does not state", () => {
  const market = { lo: 3000, hi: 5000, date: "2026-12-21", label: "" };
  const verdict = (text) => marketNote(extractSalary(text) ?? undefined, market)?.verdict ?? null;
  const rows = [
    ["$12,000 - $18,000 per year", null],
    ["$15,000 - $20,000 annually", null],
    ["$300-400 per day", null],
    ["$1,500 – $2,000 per week", null],
    ["Up to $300/year for English classes", null],
    ["Salary: 4000 USD. Up to $500 for training", null],
    ["4.6k USD", null],
    ["1.9k USD", null],
    ["3.500 USD", null],
    ["Salary from 2500 USD", "within"],
    ["Зарплата від $6000", "above"],
    ["Salary 4000 USD", "within"],
    ["до $2000", "below"],
  ];
  for (const [text, want] of rows) assert.equal(verdict(text), want, text);
  assert.equal(extractSalary("Salary from 2500 USD"), "from 2500 USD");
  assert.equal(extractSalary("$12,000 - $18,000 per year"), "$12,000 - $18,000 per year");
});

const LABEL = "Djinni, QA Automation, Ukraine, 5+ years, median vacancy range";
const MARKET = { lo: 3000, hi: 5000, date: "2026-12-21", label: LABEL };

test("marketNote: below, within or above the market range", () => {
  const rows = [
    ["$1800–2200", "below", "below market ($3000–5000)"],
    ["$2800–3500", "within", "within market ($3000–5000)"],
    ["$4500–5500", "within", "within market ($3000–5000)"],
    ["$5500–7000", "above", "above market ($3000–5000)"],
    ["up to $3000", "within", "within market ($3000–5000)"],
    ["up to $2000", "below", "below market ($3000–5000)"],
    ["$30 - $80/hour", null, null],
    [undefined, null, null],
  ];
  for (const [salary, verdict, text] of rows) {
    const note = marketNote(salary, MARKET);
    if (verdict == null) assert.equal(note, null, String(salary));
    else assert.deepEqual({ verdict: note.verdict, text: note.text }, { verdict, text }, salary);
  }
  assert.equal(marketNote("$1800–2200", MARKET).title, `${LABEL}, 2026-12-21`);
  assert.equal(marketNote("$1800–2200", { ...MARKET, label: "" }).title, "2026-12-21");
  assert.equal(marketNote("$1800–2200", null), null);
});

test("readMarket: the last row of the CSV named in the config, or null", () => {
  const dir = mkdtempSync(join(tmpdir(), "market-"));
  try {
    const head = "date,candidates,vacancies,expect_low,expect_high,avg_low,avg_high,median_low,median_high,hired_median";
    const first = "2026-12-14,14383,242,2000,4000,3000,5000,3000,5500,3000";
    const last = "2026-12-21,15116,242,2000,4000,3000,5000,3000,5000,3000";
    const write = (name, text) => writeFileSync(join(dir, name), text);
    const read = (market) => readMarket({ market }, dir);
    const want = { lo: 3000, hi: 5000, date: "2026-12-21", label: "" };

    write("m.csv", [head, first, last].join("\n") + "\n");
    assert.deepEqual(read({ csv: "m.csv" }), want);
    assert.deepEqual(read({ csv: "m.csv", label: LABEL }), { ...want, label: LABEL });
    assert.deepEqual(read({ csv: "m.csv", label: 7 }), want);

    write("crlf.csv", [head, first, last].join("\r\n") + "\r\n\r\n");
    assert.deepEqual(read({ csv: "crlf.csv" }), want);

    write("head.csv", head + "\n");
    assert.equal(read({ csv: "head.csv" }), null);

    write("swapped.csv", [head, "2026-12-21,1,1,1,1,1,1,5000,3000,1"].join("\n"));
    assert.equal(read({ csv: "swapped.csv" }), null);

    write("nan.csv", [head, "2026-12-21,1,1,1,1,1,1,n/a,5000,1"].join("\n"));
    assert.equal(read({ csv: "nan.csv" }), null);

    assert.equal(readMarket({}, dir), null);
    assert.equal(read({ csv: "missing.csv" }), null);
    assert.equal(read({ csv: 5 }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
