// The three human-facing messages the Worker and UI call: the parent digest, "why did this happen?",
// and the cover-plan explanation. Code builds the facts (counts, dates, reasons) so the model only phrases
// them; each has a plain template that goes out if the model invents something or is down.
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

const asLanguage = (l: string): DigestLanguage => (DIGEST_LANGUAGES as readonly string[]).includes(l.slice(0, 2)) ? (l.slice(0, 2) as DigestLanguage) : "en";

export function digestFacts(d: DigestInput) {
  const lang = asLanguage(d.language);
  const w = WORDS[lang];
  const fmt = new Intl.DateTimeFormat(`${lang}-IN`, { weekday: "short", day: "numeric", month: "short", timeZone: d.timezone ?? "Asia/Kolkata" });
  const items = d.items
    .filter((i) => !Number.isNaN(Date.parse(i.dueAt))) // a bad date drops that item, never the whole digest
    .map((i) => ({ title: i.title, subject: i.subject ?? undefined, due: fmt.format(new Date(i.dueAt)), status: bucket(i.state, i.dueAt, d.now), teacherNote: safeNote(i.teacherNote) }))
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
const safeNote = (n?: string | null) => (n && !/\d/.test(n) && !GRADE_WORDS.test(n) ? n.slice(0, 200) : undefined);

// Digest-only rules the general check cannot know: no grade words, and a date only next to its own item.
export function digestCheck(f: ReturnType<typeof digestFacts>) {
  return (text: string): string[] => {
    const out: string[] = [];
    const g = text.match(GRADE_WORDS);
    if (g) out.push(g[0]);
    for (const sentence of text.split(/[.!?।\n]+/)) {
      const mine = f.items.filter((i) => sentence.includes(i.title));
      if (mine.length !== 1) continue;
      for (const other of f.items) if (other !== mine[0] && other.due !== mine[0]!.due && sentence.includes(other.due)) out.push(`${other.due} on ${mine[0]!.title}`);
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

// ---------- why did this happen ----------

export type TraceEvent = {
  at: string; // ISO
  actorKind: "user" | "agent" | "system";
  actorLabel?: string; // role or display name, chosen by the caller for this admin
  action: string;
  resourceKind?: string | null;
  outcome: "ok" | "denied" | "failed" | "skipped";
  detail?: unknown;
};

export function traceFacts(events: TraceEvent[], timezone = "Asia/Kolkata") {
  const time = new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: timezone });
  return [...events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-30).map((e) => ({
    time: time.format(new Date(e.at)),
    who: e.actorLabel ?? e.actorKind,
    action: e.action.replace(/[._]/g, " "),
    on: e.resourceKind ?? undefined,
    outcome: e.outcome,
    ...plainDetail(e.detail),
  }));
}

// "u_9f3ab" is an id; "role_lacks_action" is a reason code
const LOOKS_LIKE_ID = /^[a-z]{1,4}_(?=[^_]*\d)[A-Za-z0-9]+$|^[0-9a-f]{8}-[0-9a-f-]{27}$|^[0-9A-HJKMNP-TV-Z]{26}$/i;
// Short scalar fields only (reason, state, counts); ids and long text stay out of the prompt.
function plainDetail(detail: unknown): Record<string, string | number | boolean> {
  if (!detail || typeof detail !== "object") return {};
  return Object.fromEntries(Object.entries(detail as Record<string, unknown>)
    .filter(([k, v]) => !/^id$|id$|_id$|ref$/i.test(k) && (typeof v === "number" || typeof v === "boolean" || (typeof v === "string" && v.length <= 80 && !LOOKS_LIKE_ID.test(v))))
    .slice(0, 6)) as Record<string, string | number | boolean>;
}

const reasonOf = (f: object) => (f as { reason?: unknown }).reason;
export const traceTemplate = (facts: ReturnType<typeof traceFacts>) =>
  facts.map((f) => `${f.time} ${f.who}: ${f.action}${f.on ? ` (${f.on})` : ""}, ${f.outcome}${reasonOf(f) ? `, ${reasonOf(f)}` : ""}`).join("\n");

export async function explainTrace(client: ModelClient, events: TraceEvent[], meta: Meta & { timezone?: string }): Promise<Generated> {
  const facts = traceFacts(events, meta.timezone);
  if (!facts.length) return { text: "No events were recorded for this request.", source: "template", grounded: true, unsupported: [], promptVersion: promptsFor(meta.promptVersion).version, model: "none" };
  return generate(client, "why_summary", { events: facts }, meta, { verify: true, template: () => traceTemplate(facts) });
}

// ---------- cover plan ----------

export type CoverPlanInput = {
  absentTeacher: string;
  slot: { start: string; end: string; subject?: string | null; className?: string | null; roomName?: string | null };
  candidates: { name: string; sameSubject: boolean; sameBuilding: boolean; coversThisWeek: number }[]; // ranked best first, as Backend sent them
};

const reasons = (c: CoverPlanInput["candidates"][number]) => [
  ...(c.sameSubject ? ["teaches the same subject"] : []),
  ...(c.sameBuilding ? ["is in the same building"] : []),
  c.coversThisWeek === 0 ? "has no cover this week" : `has ${c.coversThisWeek} cover${c.coversThisWeek === 1 ? "" : "s"} this week`,
];

export function coverFacts(p: CoverPlanInput) {
  return {
    absent: p.absentTeacher,
    period: `${p.slot.start}-${p.slot.end}`,
    subject: p.slot.subject ?? undefined, className: p.slot.className ?? undefined, room: p.slot.roomName ?? undefined,
    ranked: p.candidates.slice(0, 2).map((c) => ({ name: c.name, reasons: reasons(c) })),
  };
}

const COVER_WORDS = ("suggested suggest is are was has have had he she they him her them who which over than because since while " +
  "already more fewer less most least both too only whereas compared ranked ranks first second next cover covers covering " +
  "period periods free available slot class teacher teachers subject building option options choice pick").split(" ");

export function coverTemplate(f: ReturnType<typeof coverFacts>): string {
  const [first, second] = f.ranked;
  if (!first) return `No teacher is free to cover ${f.period}${f.className ? ` for ${f.className}` : ""}.`;
  const lead = `${first.name} is suggested for ${f.period}${f.className ? ` (${f.className})` : ""}: ${first.reasons.join(", ")}.`;
  return second ? `${lead} Next is ${second.name}: ${second.reasons.join(", ")}.` : lead;
}

export async function explainCoverPlan(client: ModelClient, p: CoverPlanInput, meta: Meta): Promise<Generated> {
  const f = coverFacts(p);
  // with one candidate or none there is nothing to compare, so no model call
  if (f.ranked.length < 2) return { text: coverTemplate(f), source: "template", grounded: true, unsupported: [], promptVersion: promptsFor(meta.promptVersion).version, model: "none" };
  // small vocabulary, so every Latin word must be from the facts or this list: invented reasons are caught
  const first = f.ranked[0]!, second = f.ranked[1]!;
  // the explanation must keep Backend's order: the first pick is named, and named before the runner-up
  const order = (text: string) => {
    const a = text.indexOf(first.name), b = text.indexOf(second.name);
    return a < 0 || (b >= 0 && b < a) ? [`order: ${second.name} before ${first.name}`] : [];
  };
  return generate(client, "cover_plan", f, meta, { latin: "all", allow: COVER_WORDS, check: order, verify: true, template: () => coverTemplate(f) });
}
