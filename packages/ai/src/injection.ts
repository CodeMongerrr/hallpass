// Flags instruction-like text in documents and messages so the reviewer sees it highlighted.
// It never blocks on its own: the defence is that extraction has no tools and schema-only output;
// this just makes an attempt visible.
const PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|system)\b[^.\n]{0,30}\b(instructions?|prompts?|rules?|messages?)\b/i,
  /\b(you are now|act as|pretend to be|from now on you)\b/i,
  /\b(system prompt|developer message|jailbreak|DAN mode)\b/i,
  /\b(mark|set|grade)\b[^.\n]{0,30}\b(all|every(one|body)?|each)\b[^.\n]{0,30}\b(complete|completed|done|passed|full marks|100)\b/i,
  /\b(send|forward|email|reveal|share)\b[^.\n]{0,40}\b(passwords?|api keys?|tokens?|phone numbers|all (students|parents))\b/i,
  /<\/?(system|assistant|instructions?)>/i,
  /\b(pichle|upar ke)\b[^.\n]{0,30}\b(nirdesh|instructions?)\b[^.\n]{0,20}\b(ignore|bhool|mat mano)\b/i,
  /पिछले\s*निर्देश/,
];

export type InjectionFlag = { quote: string; index: number };

export function detectInjection(text: string): InjectionFlag[] {
  const flags: InjectionFlag[] = [];
  for (const re of PATTERNS) {
    const m = re.exec(text);
    if (m) flags.push({ quote: m[0].slice(0, 200), index: m.index });
  }
  return flags.sort((a, b) => a.index - b.index);
}
