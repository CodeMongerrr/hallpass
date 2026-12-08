// Human-facing messages the Worker calls. Code builds the facts (counts, dates, status words) so the model
// only phrases them; each has a plain template that goes out if the model invents something or is down.
import type { WorkState } from "@hallpass/core";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import type { DB } from "@hallpass/db";
import { aiRuns } from "@hallpass/db/schema";
import type { ModelClient } from "./client";
import { generate, type Generated } from "./generate";
import { promptsFor } from "./prompts";
import { detectInjection } from "./injection";
import { classmateWords, cleanLabel, cleanNote, GRADE_WORDS, normalize, unsafeForParents } from "./teacher-text";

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
  classmates: string[]; // names of the other children in the class (required: [] only when there are none)
};

// Spend guard: the caller must pass what this school spent on digests today (digestSpendToday). Run one
// school's digests one after another, so each sees the spend of the one before.
export type DigestLimits = { spentTodayUsd: number; dailyCeilingUsd?: number; deadlineMs?: number };
export const DIGEST_DAILY_CEILING_USD = 1;

// What one school spent on digests since midnight in its timezone, from ai_runs.
export async function digestSpendToday(db: DB, schoolId: string, now: Date, timezone = "Asia/Kolkata"): Promise<number> {
  const [rows] = await db.select({ usd: sql<number>`coalesce(sum(${aiRuns.costUsd}), 0)` }).from(aiRuns)
    .where(and(eq(aiRuns.schoolId, schoolId), inArray(aiRuns.task, ["gen_parent_digest", "verify_parent_digest"]), gte(aiRuns.at, startOfDay(now, timezone))));
  return Number(rows?.usd ?? 0);
}

export function startOfDay(now: Date, timezone: string): Date {
  let parts: Record<string, number>;
  try {
    parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23" })
      .formatToParts(now).filter((p) => p.type !== "literal").map((p) => [p.type, Number(p.value)]));
  } catch {
    return startOfDay(now, "Asia/Kolkata");
  }
  return new Date(now.getTime() - (((parts.hour ?? 0) * 60 + (parts.minute ?? 0)) * 60 + (parts.second ?? 0)) * 1000 - now.getMilliseconds());
}

type Bucket = "done" | "handed_in" | "redo" | "stuck" | "overdue" | "to_do";
type Words = { name: string; header: (child: string) => string; anon: string; due: string; none: string; more: (n: number) => string; note: string; untitled: string } & Record<Bucket, string>;
const WORDS: Record<DigestLanguage, Words> = {
  en: { name: "English", header: (c) => `Weekly update for ${c}`, anon: "Weekly update for your child", due: "due", none: "No work was set this week.", more: (n) => `and ${n} more`, note: "Teacher's note", untitled: "an assignment", done: "done", handed_in: "handed in", redo: "needs redoing", stuck: "stuck", overdue: "overdue", to_do: "still to do" },
  hi: { name: "Hindi", header: (c) => `${c} का साप्ताहिक अपडेट`, anon: "आपके बच्चे का साप्ताहिक अपडेट", due: "अंतिम तिथि", none: "इस हफ़्ते कोई काम नहीं दिया गया।", more: (n) => `और ${n} काम`, note: "शिक्षक की टिप्पणी", untitled: "एक काम", done: "पूरा", handed_in: "जमा किया", redo: "दोबारा करना है", stuck: "अटका हुआ", overdue: "तारीख निकल गई", to_do: "बाकी" },
  kn: { name: "Kannada", header: (c) => `${c} ಅವರ ವಾರದ ವರದಿ`, anon: "ನಿಮ್ಮ ಮಗುವಿನ ವಾರದ ವರದಿ", due: "ಕೊನೆಯ ದಿನಾಂಕ", none: "ಈ ವಾರ ಯಾವುದೇ ಕೆಲಸ ನೀಡಿಲ್ಲ.", more: (n) => `ಇನ್ನೂ ${n} ಕೆಲಸ`, note: "ಶಿಕ್ಷಕರ ಟಿಪ್ಪಣಿ", untitled: "ಒಂದು ಕೆಲಸ", done: "ಪೂರ್ಣ", handed_in: "ಸಲ್ಲಿಸಲಾಗಿದೆ", redo: "ಮತ್ತೆ ಮಾಡಬೇಕು", stuck: "ಸಿಲುಕಿದೆ", overdue: "ಗಡುವು ಮೀರಿದೆ", to_do: "ಬಾಕಿ" },
  ta: { name: "Tamil", header: (c) => `${c}-இன் வாராந்திர அறிக்கை`, anon: "உங்கள் குழந்தையின் வாராந்திர அறிக்கை", due: "கடைசி நாள்", none: "இந்த வாரம் எந்தப் பணியும் கொடுக்கப்படவில்லை.", more: (n) => `மேலும் ${n} பணிகள்`, note: "ஆசிரியர் குறிப்பு", untitled: "ஒரு பணி", done: "முடிந்தது", handed_in: "சமர்ப்பிக்கப்பட்டது", redo: "மீண்டும் செய்ய வேண்டும்", stuck: "சிக்கியுள்ளது", overdue: "காலக்கெடு தாண்டியது", to_do: "நிலுவையில்" },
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
  const child = cleanLabel(d.childName, 40) ?? "";
  const blocked = classmateWords(d.classmates, new Set(child.toLowerCase().match(/\p{L}+/gu) ?? []));
  const items = d.items
    .filter((i) => !Number.isNaN(Date.parse(i.dueAt))) // a bad date drops that item, never the whole digest
    .map((i) => {
      // every teacher-written string is filtered before it can reach the model or the template
      const subject = cleanLabel(i.subject, 40, blocked) ?? undefined;
      const title = cleanLabel(i.title, 80, blocked); // null: replaced below by a numbered stand-in
      return { title, subject, due: fmt.format(new Date(i.dueAt)), status: bucket(i.state, i.dueAt, d.now), teacherNote: cleanNote(i.teacherNote, [child, title ?? "", subject ?? ""], d.classmates) };
    })
    .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
  // Stand-ins are numbered and checked against every title, so no two items share a title: one mention must
  // never cover two items in the draft checks.
  const taken = new Set(items.flatMap((i) => (i.title ? [i.title.toLowerCase()] : [])));
  let n = 0;
  // one stand-in reads as plain "an assignment"; numbers only when two or more would otherwise share it
  const single = items.filter((i) => !i.title).length === 1 && ![...taken].some((t) => t.startsWith(w.untitled.toLowerCase()));
  const titled = items.map((i) => {
    if (i.title) return { ...i, title: i.title };
    if (single) return { ...i, title: w.untitled };
    let t: string;
    do t = `${w.untitled} ${++n}`; while (taken.has(t.toLowerCase()));
    taken.add(t.toLowerCase());
    return { ...i, title: t };
  });
  const counts = Object.fromEntries(ORDER.map((b) => [b, titled.filter((i) => i.status === b).length]).filter(([, n]) => n)) as Partial<Record<Bucket, number>>;
  // status words in the target language travel with the facts, so the model never has to translate them
  return { lang, language: w.name, child, counts, statusWords: Object.fromEntries(ORDER.map((b) => [b, w[b]])), dueWord: w.due, items: titled.slice(0, 8), moreItems: Math.max(0, titled.length - 8) };
}

export function digestTemplate(f: ReturnType<typeof digestFacts>): string {
  const w = WORDS[f.lang];
  const header = f.child ? w.header(f.child) : w.anon;
  if (!f.items.length) return `${header}\n${w.none}`;
  const counts = ORDER.filter((b) => f.counts[b]).map((b) => `${w[b]}: ${f.counts[b]}`).join(" · ");
  const lines = f.items.map((i) => `- ${i.title}${i.subject ? ` (${i.subject})` : ""}: ${w[i.status]}, ${w.due} ${i.due}${i.teacherNote ? `\n  ${w.note}: "${i.teacherNote}"` : ""}`);
  return [header, counts, ...lines, ...(f.moreItems ? [`+ ${w.more(f.moreItems)}`] : [])].join("\n");
}

// Digest-only rules the general check cannot know: no grade words, and a date only next to its own item.
const SCRIPT_OUTSIDE: Record<DigestLanguage, RegExp> = {
  en: /(?![\p{Script=Latin}])\p{L}+/u,
  hi: /(?![\p{Script=Latin}\p{Script=Devanagari}])\p{L}+/u,
  kn: /(?![\p{Script=Latin}\p{Script=Kannada}])\p{L}+/u,
  ta: /(?![\p{Script=Latin}\p{Script=Tamil}])\p{L}+/u,
};

const mentions = (text: string, title: string) =>
  new RegExp(`(^|[^\\p{L}\\p{N}])${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u").test(text);

// classmates stay out of the facts (they would count as known words) but no draft may name one, in any case.
export function digestCheck(f: ReturnType<typeof digestFacts>, classmates: string[]) {
  const others = classmateWords(classmates, new Set(f.child.toLowerCase().match(/\p{L}+/gu) ?? []));
  return (raw: string): string[] => {
    const text = normalize(raw); // lookalike letters and invisible characters cannot hide a word from the checks
    const out: string[] = [];
    // letters only in Latin and the digest's own script: Devanagari in an English digest came from nowhere
    const stray = text.match(SCRIPT_OUTSIDE[f.lang]);
    if (stray) out.push(`script: ${stray[0]}`);
    const words = new Set(text.toLowerCase().match(/\p{L}+/gu) ?? []);
    for (const o of others) if (words.has(o)) out.push(`classmate: ${o}`);
    const g = text.match(GRADE_WORDS);
    if (g) out.push(g[0]);
    out.push(...unsafeForParents(text));
    // nothing that needs the parent's attention may be left out ("say all work is done")
    const lowerText = text.toLowerCase();
    // whole-word match: "an assignment 1" must not count as a mention of "an assignment 10"
    for (const i of f.items) if (["overdue", "stuck", "redo"].includes(i.status) && !mentions(lowerText, i.title.toLowerCase())) out.push(`missing: ${i.title}`);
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

export async function parentDigest(client: ModelClient, d: DigestInput, meta: Meta, limits: DigestLimits): Promise<Generated & { language: DigestLanguage }> {
  const f = digestFacts(d);
  const template = (reason?: string) => ({ text: digestTemplate(f), source: "template" as const, grounded: true, unsupported: reason ? [reason] : [], promptVersion: promptsFor(meta.promptVersion).version, model: "none", language: f.lang });
  if (!f.items.length) return template();
  // over today's spend ceiling for this school: the template, with no model call
  // a missing, null or NaN spend counts as over: the ceiling fails closed
  if (typeof limits.spentTodayUsd !== "number" || !(limits.spentTodayUsd < (limits.dailyCeilingUsd ?? DIGEST_DAILY_CEILING_USD))) return template("daily_cost_ceiling");
  const { lang, ...facts } = f;
  // anything instruction-like left in the facts after filtering never reaches the model, which also verifies
  if (detectInjection(JSON.stringify(facts)).length) return template("instruction_like_text");
  const g = await generate(client, "parent_digest", facts, meta, {
    latin: lang === "en" ? "capitalized" : "all", verify: true, check: digestCheck(f, d.classmates), template: () => digestTemplate(f), deadlineMs: limits.deadlineMs ?? 30_000,
  });
  return { ...g, language: lang };
}
