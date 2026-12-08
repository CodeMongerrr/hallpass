// Human-facing messages the Worker calls. Code builds the facts (counts, dates, status words) so the model
// only phrases them; each has a plain template that goes out if the model invents something or is down.
import type { WorkState } from "@hallpass/core";
import type { ModelClient } from "./client";
import { generate, type Generated } from "./generate";
import { promptsFor } from "./prompts";

type Meta = { correlationId: string; schoolId?: string; promptVersion?: string };

// ---------- parent digest ----------

export const DIGEST_LANGUAGES = ["en", "hi", "kn", "ta"] as const;
export type DigestLanguage = (typeof DIGEST_LANGUAGES)[number];

export type DigestInput = {
  language: string; // guardian's users.locale; anything we do not write falls back to English
  childName: string; // first name is enough; it is the only child named in the digest
  items: { title: string; subject?: string | null; dueAt: string; state: WorkState; teacherNote?: string | null }[];
  now: Date;
  timezone?: string;
};

type Bucket = "done" | "handed_in" | "redo" | "stuck" | "overdue" | "to_do";
type Words = { name: string; header: (child: string) => string; due: string; none: string; more: (n: number) => string; note: string } & Record<Bucket, string>;
const WORDS: Record<DigestLanguage, Words> = {
  en: { name: "English", header: (c) => `Weekly update for ${c}`, due: "due", none: "No work was set this week.", more: (n) => `and ${n} more`, note: "Teacher's note", done: "done", handed_in: "handed in", redo: "needs redoing", stuck: "stuck", overdue: "overdue", to_do: "still to do" },
  hi: { name: "Hindi", header: (c) => `${c} का साप्ताहिक अपडेट`, due: "अंतिम तिथि", none: "इस हफ़्ते कोई काम नहीं दिया गया।", more: (n) => `और ${n} काम`, note: "शिक्षक की टिप्पणी", done: "पूरा", handed_in: "जमा किया", redo: "दोबारा करना है", stuck: "अटका हुआ", overdue: "तारीख निकल गई", to_do: "बाकी" },
  kn: { name: "Kannada", header: (c) => `${c} ಅವರ ವಾರದ ವರದಿ`, due: "ಕೊನೆಯ ದಿನಾಂಕ", none: "ಈ ವಾರ ಯಾವುದೇ ಕೆಲಸ ನೀಡಿಲ್ಲ.", more: (n) => `ಇನ್ನೂ ${n} ಕೆಲಸ`, note: "ಶಿಕ್ಷಕರ ಟಿಪ್ಪಣಿ", done: "ಪೂರ್ಣ", handed_in: "ಸಲ್ಲಿಸಲಾಗಿದೆ", redo: "ಮತ್ತೆ ಮಾಡಬೇಕು", stuck: "ಸಿಲುಕಿದೆ", overdue: "ಗಡುವು ಮೀರಿದೆ", to_do: "ಬಾಕಿ" },
  ta: { name: "Tamil", header: (c) => `${c}-இன் வாராந்திர அறிக்கை`, due: "கடைசி நாள்", none: "இந்த வாரம் எந்தப் பணியும் கொடுக்கப்படவில்லை.", more: (n) => `மேலும் ${n} பணிகள்`, note: "ஆசிரியர் குறிப்பு", done: "முடிந்தது", handed_in: "சமர்ப்பிக்கப்பட்டது", redo: "மீண்டும் செய்ய வேண்டும்", stuck: "சிக்கியுள்ளது", overdue: "காலக்கெடு தாண்டியது", to_do: "நிலுவையில்" },
};
const ORDER: Bucket[] = ["overdue", "stuck", "redo", "to_do", "handed_in", "done"];

function bucket(state: WorkState, dueAt: string, now: Date): Bucket {
  if (state === "completed") return "done";
  if (state === "submitted") return "handed_in";
  if (state === "revision_requested") return "redo";
  if (Date.parse(dueAt) < now.getTime()) return "overdue";
  return state === "blocked" ? "stuck" : "to_do";
}

// A bad school timezone must not stop the digest: fall back to India time.
function dateFormat(lang: DigestLanguage, timezone?: string) {
  const opts = { weekday: "short", day: "numeric", month: "short" } as const;
  try {
    return new Intl.DateTimeFormat(`${lang}-IN`, { ...opts, timeZone: timezone ?? "Asia/Kolkata" });
  } catch {
    return new Intl.DateTimeFormat(`${lang}-IN`, { ...opts, timeZone: "Asia/Kolkata" });
  }
}

const asLanguage = (l: string): DigestLanguage => (DIGEST_LANGUAGES as readonly string[]).includes(l.slice(0, 2)) ? (l.slice(0, 2) as DigestLanguage) : "en";

export function digestFacts(d: DigestInput) {
  const lang = asLanguage(d.language);
  const w = WORDS[lang];
  const fmt = dateFormat(lang, d.timezone);
  const items = d.items
    .filter((i) => !Number.isNaN(Date.parse(i.dueAt))) // a bad date drops that item, never the whole digest
    .map((i) => ({ title: i.title, subject: i.subject ?? undefined, due: fmt.format(new Date(i.dueAt)), status: bucket(i.state, i.dueAt, d.now), teacherNote: safeNote(i.teacherNote, [d.childName, i.title, i.subject ?? ""]) }))
    .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
  const counts = Object.fromEntries(ORDER.map((b) => [b, items.filter((i) => i.status === b).length]).filter(([, n]) => n)) as Partial<Record<Bucket, number>>;
  // status words in the target language travel with the facts, so the model never has to translate them
  return { lang, language: w.name, child: d.childName, counts, statusWords: Object.fromEntries(ORDER.map((b) => [b, w[b]])), dueWord: w.due, items: items.slice(0, 8), moreItems: Math.max(0, items.length - 8) };
}

export function digestTemplate(f: ReturnType<typeof digestFacts>): string {
  const w = WORDS[f.lang];
  if (!f.items.length) return `${w.header(f.child)}\n${w.none}`;
  const counts = ORDER.filter((b) => f.counts[b]).map((b) => `${w[b]}: ${f.counts[b]}`).join(" · ");
  const lines = f.items.map((i) => `- ${i.title}${i.subject ? ` (${i.subject})` : ""}: ${w[i.status]}, ${w.due} ${i.due}${i.teacherNote ? `\n  ${w.note}: "${i.teacherNote}"` : ""}`);
  return [w.header(f.child), counts, ...lines, ...(f.moreItems ? [`+ ${w.more(f.moreItems)}`] : [])].join("\n");
}

// Grades never go into a digest, so a note with marks or grade words is left out rather than passed on.
const GRADE_WORDS = /\b(grades?|marks|score[sd]?|percent|fail(ed|ing)?|pass(ed)?|rank(ed)?|topper|weak)\b|%|अंक|नंबर|ग्रेड|फेल|प्रतिशत|ಅಂಕ|ಗ್ರೇಡ್|ಫೇಲ್|மதிப்பெண்|கிரேடு|தோல்வி/i;
// A note with any digit (any script), a grade word, or a name other than this child, title or subject is
// left out: it could carry marks or mention another child, and its words would then count as facts.
function safeNote(n: string | null | undefined, known: string[]): string | undefined {
  if (!n || /\p{Nd}/u.test(n) || GRADE_WORDS.test(n)) return undefined;
  const ok = new Set(known.join(" ").toLowerCase().match(/[a-z]+/g) ?? []);
  const names = (n.match(/\b[A-Z][a-z]+\b/g) ?? []).filter((w, i, all) => !ok.has(w.toLowerCase()) && !(i === 0 && n.startsWith(w)) && all);
  return names.length ? undefined : n.slice(0, 200);
}

// Digest-only rules the general check cannot know: no grade words, and a date only next to its own item.
export function digestCheck(f: ReturnType<typeof digestFacts>) {
  return (text: string): string[] => {
    const out: string[] = [];
    const g = text.match(GRADE_WORDS);
    if (g) out.push(g[0]);
    // the dates given contain periods ("டிச. 10, வியா."), so mask them before splitting into sentences
    const dues = [...new Set(f.items.map((i) => i.due))];
    let masked = text;
    dues.forEach((d, k) => { masked = masked.split(d).join(`\u0001${k}\u0001`); });
    for (const sentence of masked.split(/[.!?।\n]+/)) {
      const mine = f.items.filter((i) => sentence.includes(i.title));
      if (mine.length !== 1) continue;
      const item = mine[0]!;
      dues.forEach((d, k) => { if (d !== item.due && sentence.includes(`\u0001${k}\u0001`)) out.push(`${d} on ${item.title}`); });
      // a status word that is not this item's ("done" on an overdue item)
      const own = f.statusWords[item.status]!;
      if (!sentence.includes(own)) for (const [b, word] of Object.entries(f.statusWords)) if (b !== item.status && new RegExp(`(^|[^\\p{L}])${word}($|[^\\p{L}])`, "iu").test(sentence)) out.push(`${word} on ${item.title}`);
    }
    return out;
  };
}

export async function parentDigest(client: ModelClient, d: DigestInput, meta: Meta): Promise<Generated & { language: DigestLanguage }> {
  const f = digestFacts(d);
  if (!f.items.length) return { text: digestTemplate(f), source: "template", grounded: true, unsupported: [], promptVersion: promptsFor(meta.promptVersion).version, model: "none", language: f.lang };
  const { lang, ...facts } = f;
  const g = await generate(client, "parent_digest", facts, meta, { latin: lang === "en" ? "capitalized" : "all", verify: true, check: digestCheck(f), template: () => digestTemplate(f) });
  return { ...g, language: lang };
}
