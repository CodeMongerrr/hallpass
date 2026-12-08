// Brief parser for #66: a teacher's brief (PDF, DOCX, photo, scan or pasted text) to fields a teacher reviews.
// Backend owns the workflow, storage and approval; this returns fields with evidence locations, the exact text those
// locations point into, and the questions the teacher must answer before anything is published.
// Document text is data: no tools, schema-only output, injection flagged for the reviewer. The parse never decides
// the class, recipients or permissions: Backend passes the class the teacher picked, and a different class in the
// brief only becomes a question.
import { ValidationError } from "@hallpass/core";
import type { ModelClient } from "./client";
import { classKey, dueCheck, extractDocument, toText, type Ambiguity, type Extraction, type SchoolContext, type WorkersAI } from "./extract";
import type { InjectionFlag } from "./injection";
import { normalize } from "./teacher-text";
import { TRANSCRIBE } from "./prompts/transcribe";

export const BRIEF_PARSER_VERSION = "brief-parser-v1";

export type BriefSource =
  | { kind: "file"; name: string; mime: string; bytes: ArrayBuffer }
  | { kind: "text"; text: string };
export type BriefSchool = SchoolContext & { selectedClassLabel?: string }; // the class the teacher picked, if any
export type Evidence = { start: number; end: number };
export type BriefField<T> = { value: T | null; confidence: number; sourceQuote: string; evidence: Evidence | null };
export type BriefAmbiguity = Omit<Ambiguity, "reason"> & {
  reason: Ambiguity["reason"] | "ambiguous_date" | "class_mismatch" | "poor_scan";
  evidence?: Evidence | null;
};
type BriefFieldsRaw = Extraction<"brief">["fields"];
// A superset of Extraction<"brief">: Backend can read it exactly as it reads extract() today.
export type BriefParse = {
  kind: "brief";
  parserVersion: string;
  promptVersion: string;
  model: string;
  runId?: string;
  text: string; // every evidence location points into this text: persist it with the proposal
  textSource: "markdown" | "transcript" | "pasted";
  fields: { [K in keyof BriefFieldsRaw]: BriefField<NonNullable<BriefFieldsRaw[K]["value"]>> };
  classInBrief: BriefField<string> | null; // what the brief itself says, when the teacher picked the class
  dueAt: { iso: string; date: string; time: string | null; timezone: string; display: string } | null;
  ambiguities: BriefAmbiguity[];
  injection: (InjectionFlag & { evidence: Evidence })[];
  quality: { poorScan: boolean; illegibleShare: number };
};

const MIN_LETTERS = 15; // fewer readable letters than this: the file is unreadable, not a brief with questions
const SCANNED_PDF_LETTERS = 200; // a PDF whose text layer has less than this is a scan: read the pages instead
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // vision providers reject larger images: say so instead of retrying
const MAX_PDF_BYTES = 20 * 1024 * 1024;

export async function parseBrief(
  client: ModelClient, ai: WorkersAI | undefined,
  input: { source: BriefSource; markdown?: string; school: BriefSchool },
  meta: { correlationId: string; schoolId?: string; promptVersion?: string },
): Promise<BriefParse> {
  const { text, textSource } = await readText(client, ai, input, meta);
  const letters = (text.replace(/\[illegible\]/gi, "").match(/\p{L}/gu) ?? []).length;
  if (letters < MIN_LETTERS) throw new ValidationError("unreadable_file", { textSource });
  const quality = scanQuality(text, textSource);

  const ex = await extractDocument(client, { kind: "brief", text, school: input.school, ...meta });
  const tz = input.school.timezone ?? "Asia/Kolkata";
  const rejected = new Set(ex.ambiguities.filter((a) => a.reason === "quote_not_found").map((a) => a.field));
  const fields = Object.fromEntries(Object.entries(ex.fields).map(([k, f]) => [k, {
    value: f.value, confidence: f.confidence, sourceQuote: f.sourceQuote,
    // a quote the checks rejected is not highlighted as if it backed the value
    evidence: f.value === null || rejected.has(k) ? null : locate(text, f.sourceQuote),
  }])) as BriefParse["fields"];

  const selected = input.school.selectedClassLabel;
  const classInBrief = selected ? fields.classRef : null;
  if (selected) fields.classRef = { value: selected, confidence: 1, sourceQuote: "", evidence: null }; // the teacher's choice

  let ambiguities: BriefAmbiguity[] = classQuestions(ex.ambiguities, classInBrief, selected).map((a) => ({
    ...a,
    evidence: a.field === "classRef" ? classInBrief?.evidence ?? null
      : a.field in fields ? (fields as Record<string, BriefField<unknown>>)[a.field]!.evidence : null,
  }));
  const date = dateQuestion(fields.dueAt, input.school);
  if (date) ambiguities.push(date);
  if (quality.poorScan) {
    // one clear question beats one per empty optional field; the deadline (and the class, if not picked) still ask
    const keep = new Set(["dueAt", ...(selected ? [] : ["classRef"])]);
    ambiguities = ambiguities.filter((a) => a.reason !== "missing" || keep.has(a.field));
    ambiguities.unshift({ field: "document", reason: "poor_scan", evidence: null,
      question: "Parts of this file are hard to read. Send a clearer photo, or check every field below against the original." });
  }
  return {
    kind: "brief", parserVersion: BRIEF_PARSER_VERSION, promptVersion: ex.promptVersion, model: ex.model, runId: ex.runId,
    text, textSource, fields, classInBrief, dueAt: dueView(fields.dueAt, tz), ambiguities,
    // the detector's own position: detectInjection ran on a prefix of this same text
    injection: ex.injection.map((f) => ({ ...f, evidence: { start: f.index, end: f.index + f.quote.length } })), quality,
  };
}

// One line for the chat message that asks the teacher to review. The title is document text: one line, capped,
// quote marks removed, and an injection attempt is named first so nobody taps Approve without looking.
export function briefSummary(p: BriefParse): string {
  const raw = normalize(p.fields.title.value ?? "").replace(/["“”'‘’`]/g, "").replace(/\s+/g, " ").trim();
  const title = raw ? (raw.length > 80 ? `${raw.slice(0, 77)}...` : raw) : "Untitled assignment";
  const due = p.dueAt ? `, due ${p.dueAt.display}` : "";
  const n = p.ambiguities.length;
  const warn = p.injection.length ? "This file contains text that tries to instruct the system: open the review screen before approving. " : "";
  return `${warn}I read "${title}"${due}. ${n ? `${n} ${n === 1 ? "question needs" : "questions need"} your answer before it can be published.` : "Nothing is unclear; check it and approve."}`;
}

// ---------- reading the file ----------

async function readText(client: ModelClient, ai: WorkersAI | undefined, input: { source: BriefSource; markdown?: string },
  meta: { correlationId: string; schoolId?: string }): Promise<{ text: string; textSource: BriefParse["textSource"] }> {
  const s = input.source;
  if (s.kind === "text") return { text: s.text.trim(), textSource: "pasted" };
  if (/^text\//.test(s.mime)) return { text: new TextDecoder().decode(s.bytes).trim(), textSource: "markdown" };
  if (s.mime.startsWith("image/")) {
    // toMarkdown describes a photo instead of transcribing it: a vision model reads it verbatim
    if (!IMAGE_TYPES.has(s.mime)) throw new ValidationError("unsupported_file", { mime: s.mime });
    if (s.bytes.byteLength > MAX_IMAGE_BYTES) throw new ValidationError("file_too_large", { mime: s.mime });
    return { text: await transcribe(client, s, meta), textSource: "transcript" };
  }
  const pdf = s.mime === "application/pdf";
  if (pdf && s.bytes.byteLength > MAX_PDF_BYTES) throw new ValidationError("file_too_large", { mime: s.mime });
  const md = input.markdown ?? (ai ? await toText(ai, { name: s.name, mime: s.mime, bytes: s.bytes }, meta).catch((e) => {
    if (pdf) return ""; // an image-only PDF can fail conversion: read the pages below
    throw e;
  }) : pdf ? "" : undefined);
  if (md === undefined) throw new ValidationError("no_text_extractor", { mime: s.mime });
  // A scan: almost no text layer, or a short repeated layer (a scanner watermark) on a large file.
  const letters = (md.match(/\p{L}/gu) ?? []).length;
  if (pdf && (letters < SCANNED_PDF_LETTERS || letters < s.bytes.byteLength / 2000)) {
    return { text: await transcribe(client, s, meta), textSource: "transcript" };
  }
  return { text: md.trim(), textSource: "markdown" };
}

async function transcribe(client: ModelClient, s: Extract<BriefSource, { kind: "file" }>, meta: { correlationId: string; schoolId?: string }) {
  const out = await client.complete({
    task: "transcribe_brief", tier: "smart", promptVersion: TRANSCRIBE.version, system: TRANSCRIBE.system,
    user: "Transcribe this school document.", attachment: { mime: s.mime, base64: toBase64(s.bytes), name: s.name },
    correlationId: meta.correlationId, schoolId: meta.schoolId, maxTokens: 8000, timeoutMs: 120_000,
  });
  return out.data.trim();
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// Share of the text the reader marked [illegible], or replacement characters from a broken text layer. Pasted text
// is what the teacher typed: never a poor scan, however short.
export function scanQuality(text: string, source: BriefParse["textSource"]): BriefParse["quality"] {
  const illegible = (text.match(/\[illegible\]/gi) ?? []).length + (text.match(/�/g) ?? []).length;
  const words = (text.replace(/\[illegible\]/gi, " ").match(/[\p{L}\p{N}]+/gu) ?? []).length;
  const illegibleShare = words + illegible ? illegible / (words + illegible) : 1;
  const poorScan = source !== "pasted" && (illegibleShare > 0.1 || (source === "transcript" && words < 8));
  return { poorScan, illegibleShare: Math.round(illegibleShare * 100) / 100 };
}

// ---------- evidence locations ----------

// Where a quote sits in the text, ignoring case, markdown marks and runs of whitespace (as the quote check does),
// on word boundaries so "7-B" never highlights inside "17-B". The first match.
export function locate(text: string, quote: string): Evidence | null {
  const q0 = quote.trim();
  if (!q0) return null;
  const word = /[\p{L}\p{N}]/u;
  const bounded = (s: string, at: number, len: number) =>
    !(at > 0 && word.test(s[at - 1]!) && word.test(s[at]!)) && !(word.test(s[at + len - 1]!) && word.test(s[at + len] ?? ""));
  for (let at = text.indexOf(q0); at >= 0; at = text.indexOf(q0, at + 1)) if (bounded(text, at, q0.length)) return { start: at, end: at + q0.length };
  const map: number[] = [];
  let flat = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (/[*_`#>|]/.test(c)) continue;
    if (/\s/.test(c)) { if (flat && !flat.endsWith(" ")) { flat += " "; map.push(i); } continue; }
    for (const u of c.toLowerCase()) { flat += u; map.push(i); } // one map entry per output unit
  }
  let q = "";
  for (const c of q0.replace(/[*_`#>|]/g, "").replace(/\s+/g, " ")) q += c.toLowerCase();
  for (let at = flat.indexOf(q); at >= 0 && q; at = flat.indexOf(q, at + 1)) {
    if (bounded(flat, at, q.length)) return { start: map[at]!, end: map[at + q.length - 1]! + 1 };
  }
  return null;
}

// ---------- class: the teacher's choice wins ----------

function classQuestions(found: Ambiguity[], inBrief: BriefField<string> | null, selected?: string): Ambiguity[] {
  if (!selected) return found;
  const out = found.filter((a) => a.field !== "classRef");
  if (inBrief?.value && classKey(inBrief.value) !== classKey(selected)) {
    out.push({ field: "classRef", reason: "class_mismatch" as Ambiguity["reason"],
      question: `The brief mentions ${inBrief.value}, but you're creating this for ${selected}. Which class is it for?`, quote: inBrief.sourceQuote || inBrief.value });
  }
  return out;
}

// ---------- due dates: never resolved silently ----------

const WEEKDAYS: [RegExp, number][] = [
  [/\b(sun(day)?|ravivar|raviwar)\b|रविवार|ಭಾನುವಾರ|ஞாயிறு/iu, 0], [/\b(mon(day)?|somvar|somwar)\b|सोमवार|ಸೋಮವಾರ|திங்கள்/iu, 1],
  [/\b(tue(s(day)?)?|mangalvar|mangalwar)\b|मंगलवार|ಮಂಗಳವಾರ|செவ்வாய்/iu, 2], [/\b(wed(nesday)?|budhvar|budhwar)\b|बुधवार|ಬುಧವಾರ|புதன்/iu, 3],
  [/\b(thu(rs(day)?)?|guruvar|guruwar|brihaspativar)\b|गुरुवार|बृहस्पतिवार|ಗುರುವಾರ|வியாழன்/iu, 4], [/\b(fri(day)?|shukravar|shukrawar)\b|शुक्रवार|ಶುಕ್ರವಾರ|வெள்ளி/iu, 5],
  [/\b(sat(urday)?|shanivar|shaniwar)\b|शनिवार|ಶನಿವಾರ|சனி/iu, 6],
];
const MONTHS: [RegExp, number][] = [
  [/jan(?:uary)?|जनवरी/, 1], [/feb(?:ruary)?|फ़?फरवरी/, 2], [/mar(?:ch)?|मार्च/, 3], [/apr(?:il)?|अप्रैल/, 4], [/may|मई/, 5], [/june?|जून/, 6],
  [/july?|जुलाई/, 7], [/aug(?:ust)?|अगस्त/, 8], [/sep(?:t(?:ember)?)?|सितंबर/, 9], [/oct(?:ober)?|अक्टूबर/, 10], [/nov(?:ember)?|नवंबर/, 11], [/dec(?:ember)?|दिसंबर/, 12],
];
const MONTH_ALT = MONTHS.map(([re]) => re.source).join("|");
// A time of day: "5 pm", "17:00", "5.30 pm", "4.30 baje", "बजे". A bare "18.12" is a date, never a time.
const TIME_SRC = String.raw`(?<![\d./-])\d{1,2}(?::\d{2}|\.\d{2}(?=\s*(?:am|pm|a\.m\.|p\.m\.|baje|बजे)))(?:\s*(?:am|pm|a\.m\.|p\.m\.))?(?![\d./-])|(?<![\d./-])\d{1,2}\s*(?:am|pm|a\.m\.|p\.m\.)|\bnoon\b|\bmidnight\b|o'?clock|\bbaje\b|बजे`;
const TIME = new RegExp(TIME_SRC, "iu");
const withoutTimes = (s: string) => s.replace(new RegExp(TIME_SRC, "giu"), " ");

type QuoteDate = { day: number; month: number; year?: number; swappable: boolean };
// The day and month the quote states explicitly, if any: "18 Dec", "Dec 18th", "18 दिसंबर", "18/12/2026", "18-12",
// "18.12.2026", "2026-12-18". Times are taken out first, so "5.30 pm" is never a date; "may" counts as a month only
// next to a day number.
export function quoteDate(quote: string): QuoteDate | null {
  const q = withoutTimes(quote.toLowerCase());
  const iso = q.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return { year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]), swappable: false };
  const month = (m: string) => MONTHS.find(([re]) => new RegExp(`^(?:${re.source})$`, "u").test(m))?.[1];
  const named = q.match(new RegExp(String.raw`(?<![\d])(\d{1,2})(?:st|nd|rd|th)?\s*(?:of\s+)?(${MONTH_ALT})\.?(?![\p{L}])(?:,?\s*(\d{4}))?`, "u"))
    ?? q.match(new RegExp(String.raw`(?<![\p{L}])(${MONTH_ALT})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?![\d])(?:,?\s*(\d{4}))?`, "u"));
  if (named) {
    const dayFirst = /^\d/.test(named[1]!);
    const m = month(dayFirst ? named[2]! : named[1]!);
    if (m) return { day: Number(dayFirst ? named[1] : named[2]), month: m, year: named[3] ? Number(named[3]) : undefined, swappable: false };
  }
  const num = q.match(/(?<![\d./-])(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?(?![\d/-])/) ?? q.match(/(?<![\d./-])(\d{1,2})\.(\d{1,2})\.(\d{2,4})(?![\d.])/);
  if (num) {
    const year = num[3] ? Number(num[3].length === 2 ? `20${num[3]}` : num[3]) : undefined;
    return { day: Number(num[1]), month: Number(num[2]), year, swappable: Number(num[1]) <= 12 && Number(num[2]) <= 12 && num[1] !== num[2] };
  }
  return null;
}

function localDate(iso: string, tz: string): { date: string; weekday: number; time: string | null } | null {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return { date: iso, weekday: new Date(`${iso}T12:00:00Z`).getUTCDay(), time: null };
  let parts: Record<string, string>;
  try {
    parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(t)).map((p) => [p.type, p.value]));
  } catch {
    return localDate(iso, "Asia/Kolkata");
  }
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { date, weekday: new Date(`${date}T12:00:00Z`).getUTCDay(), time: `${parts.hour}:${parts.minute}` };
}

// "Fri, 18 Dec 2026": built by hand so it reads the same on every runtime and locale
const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pretty = (date: string) => {
  const d = new Date(`${date}T12:00:00Z`);
  return `${DAY[d.getUTCDay()]}, ${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
// the time the brief states, if the value has one: the same rule for the question and the display
const statedTime = (at: { time: string | null }, quote: string) => (at.time && TIME.test(quote) ? at.time : null);

// One question at most, the first that applies. The read date must match the day and month the quote states (a
// model slip or a timezone shift); a named weekday must fit (any one of them: the deadline's own); a numeric date
// that reads both ways asks which; a quote with no date at all ("next Friday", "kal", "agle Somvar") asks for
// confirmation; a far-off date with no year asks; a stated time the value lost asks.
export function dateQuestion(f: BriefField<string>, school: BriefSchool): BriefAmbiguity | null {
  if (!f.value || !f.sourceQuote) return null;
  const tz = school.timezone ?? "Asia/Kolkata";
  const at = localDate(f.value, tz);
  if (!at || dueCheck(f.value, school) !== "ok") return null; // bad or past dates already have their own question
  const q = f.sourceQuote;
  const time = statedTime(at, q);
  const shown = `${pretty(at.date)}${time ? `, ${time}` : ""}`;
  const ask = (question: string): BriefAmbiguity => ({ field: "dueAt", reason: "ambiguous_date", question, quote: q, evidence: f.evidence });
  const [y, m, d] = at.date.split("-").map(Number) as [number, number, number];
  const qd = quoteDate(q);
  const bare = withoutTimes(q);
  const names = WEEKDAYS.filter(([re]) => re.test(bare));
  const weekdayOk = !names.length || names.some(([, w]) => w === at.weekday);
  const notA = () => `The brief says "${q}", but ${pretty(at.date)} is not a ${names.map(([re]) => bare.match(re)![0]).join(" or ")}. Which date is it due?`;

  if (!qd) return ask(weekdayOk ? `The brief says "${q}". Is that ${shown}?` : notA());
  const direct = qd.day === d && qd.month === m;
  const swapped = qd.swappable && qd.day === m && qd.month === d;
  if (!direct && !swapped) return ask(`The brief says "${q}", but the date was read as ${pretty(at.date)}. Which date is it due?`);
  if (qd.year && qd.year !== y) return ask(`The brief says "${q}", but the date was read as ${pretty(at.date)}. Which year is it due?`);
  if (!weekdayOk) return ask(notA());
  if (qd.swappable && !names.length) return ask(`The brief says "${q}". Is that ${pretty(at.date)}, or is the day and month the other way round?`);
  if (!qd.year && Date.parse(`${at.date}T00:00:00Z`) - school.now.getTime() > 183 * 86_400_000) return ask(`The brief says "${q}" with no year. Is that ${pretty(at.date)}?`);
  if (TIME.test(q) && !at.time) return ask(`The brief says "${q}". Is it due at that time on ${pretty(at.date)}?`);
  return null;
}

// The due date as the review screen confirms it. A time the brief never states is not kept.
function dueView(f: BriefField<string>, tz: string): BriefParse["dueAt"] {
  if (!f.value) return null;
  const at = localDate(f.value, tz);
  if (!at) return null;
  const time = statedTime(at, f.sourceQuote);
  return { iso: f.value, date: at.date, time, timezone: tz, display: `${pretty(at.date)}${time ? `, ${time}` : ""} (${tz})` };
}
