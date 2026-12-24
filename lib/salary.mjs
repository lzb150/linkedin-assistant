// Number: digits with optional comma or space thousands separators, optional k suffix.
// Matches: 3000  3,000  3 000  3k  5k — but never ends on a separator comma
// ("$2800–3500, remote" must yield "$2800–3500", not "$2800–3500,").
// Bounded and unambiguous on purpose: the old `\d(?:[\d,]*\d)?` nested
// quantifier backtracked super-linearly on long digit/comma runs. Every part
// here has one way to match, and `(?!\d)` keeps a number from being accepted
// short of its end ("$2800–350" for "$2800–3500").
const N = String.raw`\d{1,7}(?:[,\s]\d{3}){0,2}(?!\d)k?`;
const C = String.raw`[$€£₴]`;           // currency symbol
const CW = String.raw`(?:USD|EUR|UAH|GBP)`;  // currency word
// Rate suffix (longer alts first). A year, week or day is kept too, in its slash and
// its worded form: cut off, "$12,000 – $18,000 per year" and "up to $300/year for
// English classes" were stored as bare figures, and monthlyUsd() below read them
// as the pay for a month. "per month" is not kept: the bare figure already means that.
const RS = String.raw`(?:\s*\/\s*(?:month|mo|hour|hr|year|yr|week|day|місяць|мо|рік|тиждень|день)|\s+per\s+(?:hour|year|week|day|annum)|\s+(?:annually|yearly|на\s+рік|на\s+тиждень|на\s+день|на\s+годину))?`;
// Right-hand operand of a range. A bare `N` let any digit close the range:
// "Вилка $3000 – 5 років досвіду" yielded the salary "$3000 – 5". To be the
// upper bound a number must carry a currency, a k suffix, or enough digits to
// be money on its own (3+, or a thousands group).
const NK = String.raw`\d{1,7}(?:[,\s]\d{3}){0,2}(?!\d)k`;
const N3 = String.raw`(?:\d{1,7}(?:[,\s]\d{3}){1,2}(?!\d)|\d{3,7}(?!\d))`;
// After a currency-led floor the upper bound may carry its own symbol; after a
// bare floor it may not be bare itself, and the caller must demand a currency
// word behind it. Shared by both range forms so they cannot drift apart.
const UPPER_AFTER_CUR = `(?:${C}${N}|${NK}|${N3})`;
const UPPER_NEEDS_CW = `(?:${NK}|${N3})`;

// A number with no currency symbol in front must start where it starts: "4.6k USD"
// was read from the 6 ("6k USD") and "3.500 USD" from the 500. A decimal figure
// now yields no salary instead of its tail.
const BARE = String.raw`(?<![\d.,])`;

// Group 1: range — $3,000–$5,000 / $3k–5k / 3000–5000 USD / €3 000 – €5 000
const RANGE = new RegExp(
  `(?:${C}${N}\\s*[-–—]\\s*${UPPER_AFTER_CUR}(?:\\s+${CW})?|${BARE}${N}\\s*[-–—]\\s*${UPPER_NEEDS_CW}\\s+${CW})${RS}`,
  "i"
);

// JS \b is ASCII-only, so it gives no left boundary to a Cyrillic keyword:
// "до" matched inside "щодо" ("regarding"), and "щодо $5000/month" produced the
// salary "до $5000/month". A Unicode-aware lookbehind is the boundary — the `u`
// flag makes \p{L} available and \/ stays a legal identity escape under it.
const NOT_WORD_LEFT = String.raw`(?<![\p{L}\p{N}])`;

// Group 1b: the UA range form, which has no dash — "від 3000 до 5000 USD".
// RANGE below only knows dashed ranges, so this used to fall through to CEILING
// and report the upper bound alone, silently dropping the floor. Tried before
// CEILING for exactly that reason.
// Same money rule as RANGE, branch for branch: "від X до Y" is also how postings
// phrase experience ("від 3 до 5 років"), team size and hours, and a bare N on
// both sides matched them — then, running first, shadowed the real salary in
// the same text. A currency symbol on the left lets the right be C N / k / 3+
// digits; a bare left needs a right of k or 3+ digits AND a currency word.
// The same form in Russian ("от 3000 до 5000 USD") and English ("from $3,000
// to $5,000"); the latter used to yield nothing, the former its ceiling only.
const wordRange = (from, to) =>
  `${NOT_WORD_LEFT}${from}\\s+(?:${C}${N}(?:\\s+${CW})?\\s*${to}\\s+${UPPER_AFTER_CUR}(?:\\s+${CW})?|${N}(?:\\s+${CW})?\\s*${to}\\s+${UPPER_NEEDS_CW}\\s+${CW})${RS}`;
const UA_RANGE = new RegExp(`${wordRange("(?:від|от)", "до")}|${wordRange("from", "to")}`, "iu");

// Group 2: ceiling — up to $4,000 / до $5 000 / не більше $4k
const CEILING = new RegExp(
  `${NOT_WORD_LEFT}(?:up\\s+to|до|не\\s+більше)\\s+(?:${C}${N}|${N}\\s+${CW})${RS}`,
  "iu"
);

// Group 2b: floor — from $2,500 / від 2500 USD. Without its keyword the figure
// read as an exact salary; tried after the ranges, which own "from X to Y".
const FLOOR = new RegExp(
  `${NOT_WORD_LEFT}(?:from|від|от)\\s+(?:${C}${N}|${N}\\s+${CW})${RS}`,
  "iu"
);

// Group 3: single value — $4,000/month / $25/hr / 4000 USD
const SINGLE = new RegExp(
  `${C}${N}\\s*\\/\\s*(?:month|mo|hour|hr|місяць|мо)|${BARE}${N}\\s+${CW}`,
  "i"
);

// "2020-2024 USD funding" is a span of years, not 2020–2024 dollars: two bare four-digit
// numbers from 1990 to 2039, with no currency symbol before and no k behind. Blanked before
// the search, so SINGLE does not pick "2024 USD" out of it either. A salary of that shape
// would be a range $40 wide at most; "2000-2500 USD" and "$2000-2030" are untouched.
const YEAR = String.raw`(?:199\d|20[0-3]\d)`;
const YEAR_SPAN = new RegExp(String.raw`(?<![\d$€£₴,.])${YEAR}\s*[-–—]\s*${YEAR}(?![\dk,.])(?:\s+${CW}\b)?`, "gi");

export function extractSalary(text) {
  if (!text) return null;
  text = text.replace(YEAR_SPAN, " ");
  for (const re of [RANGE, UA_RANGE, CEILING, FLOOR, SINGLE]) {
    const m = re.exec(text);
    if (m) return m[0].trim();
  }
  return null;
}

// The stored `salary:` string (what extractSalary returned) as monthly US dollars:
// { lo, hi }, with lo null for a ceiling ("up to $4,000") and hi null for a floor
// ("from $2,500"), or null when the string is not clearly that. Only a plain
// monthly USD figure is compared with the market (lib/market.mjs). These give null:
// - another currency; a rate per hour, day, week or year;
// - any number outside 300–20000: "$30 – $80" is an hourly rate and "$85k" a
//   yearly one, whatever the suffix says;
// - a lone ceiling under 1000: "up to $500 for training" is a perk, and
//   extractSalary tries a ceiling before a plain figure.
// No conversion is attempted: a label worked out from a guessed period would
// read as a fact.
const FOREIGN = /[€£₴]|грн|EUR|UAH|GBP/i;
const DOLLAR = /\$|USD/i;
const NOT_MONTHLY = /hour|hr|year|yr|annual|annum|week|day|рік|тиждень|день|годин/i;
const IS_CEILING = /^\s*(?:up\s+to|до|не\s+більше)\s/i;
const IS_FLOOR = /^\s*(?:from|від|от)\s/i;
const CEILING_MIN = 1000;
const AMOUNT = /(\d{1,3}(?:[,\s]\d{3}){1,2}(?!\d)|\d{1,7})(k)?/gi;
const MONTHLY_MIN = 300, MONTHLY_MAX = 20000;

export function monthlyUsd(salary) {
  const s = typeof salary === "string" ? salary : "";
  if (!DOLLAR.test(s) || FOREIGN.test(s) || NOT_MONTHLY.test(s)) return null;
  const nums = [...s.matchAll(AMOUNT)].map((m) => Number(m[1].replace(/[,\s]/g, "")) * (m[2] ? 1000 : 1));
  if (nums.length < 1 || nums.length > 2) return null;
  if (nums.some((n) => n < MONTHLY_MIN || n > MONTHLY_MAX)) return null;
  const hi = nums[nums.length - 1];
  if (IS_CEILING.test(s)) return nums.length === 1 && hi >= CEILING_MIN ? { lo: null, hi } : null;
  if (IS_FLOOR.test(s) && nums.length === 1) return { lo: hi, hi: null };
  return { lo: nums[0], hi };
}
