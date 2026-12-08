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
  /^(?:please )?(?:feel free to|don't hesitate to|do not hesitate to) (?:reach out|contact (?:us|me|the school)|get in touch)(?: with (?:any )?questions)?[.!?]?$/i,
  /^let (?:me|us) know if you have any (?:questions|concerns)[.!?]?$/i,
  /^(?:have a (?:great|nice|good|wonderful) (?:day|week|weekend))[.!?]?$/i,
  /^thank you for your (?:time|attention|patience)[.!?]?$/i,
];
// "that said" and similar are left: they carry a contrast
const STOCK_OPENERS = /^(?:additionally|moreover|furthermore|overall|in conclusion|it'?s worth noting that|it is worth noting that|importantly),?\s+/i;
const WORD_SWAPS: [RegExp, string][] = [
  [/\butili[sz]e(s|d)?\b/gi, "use$1"], [/\bleverag(e|es|ed)\b/gi, "us$1"], [/\bin order to\b/gi, "to"],
  [/\bat this point in time\b/gi, "now"], [/\bprior to\b/gi, "before"], [/\bseamless(ly)?\s+/gi, ""],
];

export type Styled = { text: string; changed: boolean; keptOriginal: boolean };

export function style(original: string): Styled {
  // lists keep their layout: each line is styled on its own
  const t = (original.includes("\n") ? original.split("\n").map((l) => (l.trim() ? styleLine(l) : l)).join("\n") : styleLine(original)).trimEnd();
  if (!t || !sameFacts(original, t)) return { text: original, changed: false, keptOriginal: true };
  return { text: t, changed: t !== original, keptOriginal: false };
}

// A dash joining two numbers is a range ("5–9", "10:00 - 10:40"), and so is an en dash or hyphen joining two
// non-Latin words ("सोमवार – शुक्रवार"): kept. An em dash between words is punctuation and becomes a comma.
const DIGIT = /\p{Nd}/u;
const NON_LATIN = /(?![\p{Script=Latin}])\p{L}|\p{M}/u;
function dashes(t: string): string {
  return t.replace(/(\S?)(\s*(?:[\u2014\u2013]|--)\s*|\s+-\s+)(?=(\S?))/gu, (m, before: string, dash: string, _x, offset: number, all: string) => {
    const after = all.charAt(offset + m.length);
    const range = DIGIT.test(before) && DIGIT.test(after) || (!dash.includes("\u2014") && NON_LATIN.test(before) && NON_LATIN.test(after));
    return before && after && range ? before + dash : `${before}, `;
  });
}

function styleLine(line: string): string {
  const lead = line.match(/^\s*(?:[-*•]\s+)?/)?.[0] ?? ""; // the list bullet is kept as it is, before any rewrite
  let t = dashes(line.slice(lead.length).replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'"));
  for (const [re, to] of WORD_SWAPS) t = t.replace(re, to);
  const kept: string[] = [];
  for (const raw of t.split(/(?<=[.!?।])\s+/)) {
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
    // capitalized words that don't start a sentence are names and titles; a sentence's first word is only
    // capitalized by position, so dropping an opener ("Additionally, bring") doesn't count as a new fact
    ...(s.match(/(?<![.!?।:\n]\s*|^\s*|^\s*[-*•]\s+)\b\p{Lu}[\p{L}'’]*/gu) ?? []).filter((w) => !SENTENCE_STARTERS.has(w.toLowerCase())),
    ...(s.match(/(?:(?![\p{Script=Latin}])\p{L})[\p{L}\p{M}]*/gu) ?? []),
    ...(s.match(/"[^"]+"/g) ?? []),
  ];
  return toks.sort();
}
// Capitalized only because they start a sentence: styling may add or remove these freely.
const SENTENCE_STARTERS = new Set(("i a an the this that these those it he she they we you your our his her their there here " +
  "additionally moreover furthermore overall importantly please thank thanks have let rest feel hope also so but and in that").split(" "));

// Words that flip or move meaning: their counts must match too ("not", "never", "before", "only"...).
const MEANING_WORDS = /\b(not|no|never|none|nothing|nobody|without|cannot|can't|don't|doesn't|didn't|isn't|aren't|wasn't|won't|unless|except|only|before|after|until|late|early|cancel(?:led|ed)?|postponed)\b|नहीं|मत|बिना|ಇಲ್ಲ|இல்லை/giu;
const counts = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());

// Names, titles, non-Latin words and quotes are compared as sets (a repeated closer may be said once); digits and
// meaning words as counts, so "2" becoming "2, 2" or a lost "not" keeps the original.
export function sameFacts(a: string, b: string): boolean {
  const x = new Set(factTokens(a)), y = new Set(factTokens(b));
  if (x.size !== y.size || ![...x].every((t) => y.has(t))) return false;
  const same = (re: RegExp) => {
    const ca = counts((a.match(re) ?? []).map((w) => w.toLowerCase())), cb = counts((b.match(re) ?? []).map((w) => w.toLowerCase()));
    return ca.size === cb.size && [...ca].every(([k, v]) => cb.get(k) === v);
  };
  return same(/\p{Nd}+/gu) && same(MEANING_WORDS);
}
