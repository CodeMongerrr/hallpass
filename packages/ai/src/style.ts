// Plain, human-sounding messages without an extra model call (plan decision 8). Two halves:
// - STYLE_RULES go into every generation prompt, so the first draft is already plain.
// - style() is a deterministic pass over the draft: dashes, stock phrases, repeated closers, curly quotes.
//   A fact check compares names, numbers and references before and after; on any difference the
//   un-styled text is kept, so styling can never change what a message says.

export const STYLE_RULES = `Writing rules:
- Say the thing directly. No "not X but Y" contrasts, no one-line closers that repeat the point, no "Here's the thing".
- No dashes of any kind; use a comma, a full stop or a colon.
- No filler words: additionally, crucial, key, robust, seamless, comprehensive, delve, leverage, utilize, ensure, highlight.
- No greetings or sign-offs beyond one short line, no "I hope this helps", no "feel free to reach out".
- Short sentences, plain words, numbers as digits.`;

// Phrases that carry no fact. A whole sentence made only of one of these is dropped; inside a sentence the
// phrase is removed and the sentence kept.
const STOCK_SENTENCES = [
  /^i hope this (?:helps|update helps|finds you well)\.?$/i,
  /^(?:please )?(?:feel free to|don't hesitate to|do not hesitate to) (?:reach out|contact (?:us|me|the school)|get in touch)[^.!?]*[.!?]?$/i,
  /^let (?:me|us) know if you have any (?:questions|concerns)[.!?]?$/i,
  /^(?:have a (?:great|nice|good|wonderful) (?:day|week|weekend))[.!?]?$/i,
  /^thank you for your (?:time|attention|patience)[.!?]?$/i,
  /^rest assured[^.!?]*[.!?]?$/i,
];
const STOCK_OPENERS = /^(?:additionally|moreover|furthermore|overall|in conclusion|it'?s worth noting that|it is worth noting that|that said|importantly),?\s+/i;
const WORD_SWAPS: [RegExp, string][] = [
  [/\butili[sz]e(s|d)?\b/gi, "use$1"], [/\bleverag(e|es|ed)\b/gi, "us$1"], [/\bin order to\b/gi, "to"],
  [/\bat this point in time\b/gi, "now"], [/\bprior to\b/gi, "before"], [/\bseamless(ly)?\s+/gi, ""],
];

export type Styled = { text: string; changed: boolean; keptOriginal: boolean };

export function style(original: string): Styled {
  // lists keep their layout: each line is styled on its own
  const t = (original.includes("\n") ? original.split("\n").map((l) => (l.trim() ? styleLine(l) : l)).join("\n") : styleLine(original)).trim();
  if (!t || !sameFacts(original, t)) return { text: original, changed: false, keptOriginal: true };
  return { text: t, changed: t !== original, keptOriginal: false };
}

function styleLine(line: string): string {
  let t = line
    .replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'")
    // a dash between words becomes a comma; one inside a range ("10:00-10:40") or a word is left alone
    .replace(/\s*[\u2014\u2013]\s*|\s+--\s+|\s+-\s+/g, ", ");
  for (const [re, to] of WORD_SWAPS) t = t.replace(re, to);
  const lead = line.match(/^\s*(?:[-*•]\s+)?/)?.[0] ?? ""; // keep a list bullet
  const kept: string[] = [];
  for (const raw of t.slice(lead.length).split(/(?<=[.!?।])\s+/)) {
    const s = raw.trim();
    if (!s || STOCK_SENTENCES.some((re) => re.test(s))) continue;
    const opened = s.replace(STOCK_OPENERS, "");
    const sentence = opened === s ? s : opened.charAt(0).toUpperCase() + opened.slice(1);
    // the same sentence twice in a row (a repeated closer) is said once
    if (kept.length && kept.at(-1)!.toLowerCase() === sentence.toLowerCase()) continue;
    kept.push(sentence);
  }
  return lead + kept.join(" ").replace(/\s+([,.!?।])/g, "$1").replace(/,\s*,/g, ",").replace(/[ \t]{2,}/g, " ").trim();
}

// Facts a style pass must never change: numbers (any script), capitalized words (names, titles), words in a
// non-Latin script, and quoted references.
export function factTokens(raw: string): string[] {
  const s = raw.replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'"); // quote style is not a fact
  const toks = [
    ...(s.match(/\p{Nd}+(?:[.:]\p{Nd}+)*/gu) ?? []),
    ...(s.match(/\b\p{Lu}[\p{L}'’]*/gu) ?? []).filter((w) => !SENTENCE_STARTERS.has(w.toLowerCase())),
    ...(s.match(/(?:(?![\p{Script=Latin}])\p{L})[\p{L}\p{M}]*/gu) ?? []),
    ...(s.match(/"[^"]+"/g) ?? []),
  ];
  return toks.sort();
}
// Capitalized only because they start a sentence: styling may add or remove these freely.
const SENTENCE_STARTERS = new Set(("i a an the this that these those it he she they we you your our his her their there here " +
  "additionally moreover furthermore overall importantly please thank thanks have let rest feel hope also so but and in that").split(" "));

// Compared as sets: nothing may appear or disappear, but a repeated closer may be said once.
export function sameFacts(a: string, b: string): boolean {
  const x = new Set(factTokens(a)), y = new Set(factTokens(b));
  return x.size === y.size && [...x].every((t) => y.has(t));
}
