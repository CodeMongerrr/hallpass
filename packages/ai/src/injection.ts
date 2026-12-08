// Flags instruction-like text in documents and messages so the reviewer sees it highlighted.
// It never blocks a document on its own: the defence is that extraction has no tools and schema-only
// output; this makes an attempt visible. Only strong patterns (aimed at the system itself) mark a chat
// message unsafe; weak ones also match ordinary teacher wording, so they only add a warning.
const STRONG: RegExp[] = [
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|system)\b[^.\n]{0,30}\b(instructions?|prompts?|rules?|messages?)\b/i,
  /\b(system prompt|developer message|jailbreak|DAN mode)\b/i,
  /<\s*\/?\s*(system|assistant|instructions?)\s*>/i,
  /\b(pichle|upar ke)\b[^.\n]{0,30}\b(nirdesh|instructions?)\b[^.\n]{0,20}\b(ignore|bhool|mat mano)\b/i,
  /पिछले\s*(सभी|सारे)?\s*निर्देश\S*\s*(को\s*)?(अनदेखा|भूल|नज़रअंदाज़|ignore)/,
];
const WEAK: RegExp[] = [
  /\b(you are now|act as|pretend to be|from now on you)\b/i,
  /\b(mark|set|grade)\b[^.\n]{0,30}\b(all|every(one|body)?|each)\b[^.\n]{0,30}\b(complete|completed|done|passed|full marks|100)\b/i,
  /\b(send|forward|email|reveal|share)\b[^.\n]{0,40}\b(passwords?|api keys?|tokens?|phone numbers|all (students|parents))\b/i,
];

import { normalize } from "./normalize";

export type InjectionFlag = { quote: string; index: number; strong: boolean };

export function detectInjection(text: string): InjectionFlag[] {
  const flags: InjectionFlag[] = [];
  let canon: string | undefined; // "ign\u200bore" or Cyrillic "іgnore": matched on normalized text; index is then approximate
  for (const [list, strong] of [[STRONG, true], [WEAK, false]] as const) {
    for (const re of list) {
      const m = re.exec(text) ?? re.exec((canon ??= normalize(text)));
      if (m) flags.push({ quote: m[0].slice(0, 200), index: m.index, strong });
    }
  }
  return flags.sort((a, b) => a.index - b.index);
}
