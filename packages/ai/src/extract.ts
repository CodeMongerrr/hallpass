// Document extraction: brief, policy, timetable. The model fills a schema; plain code then checks every
// field against the document and the school, and turns each problem into a question for the reviewer.
import { z } from "zod";
import { MIN_CONFIDENCE, ValidationError } from "@hallpass/core";
import { runAi, type AiMeta } from "./workers-ai";
import { asciiDigits } from "./generate";
import type { ModelClient } from "./client";
import { dataBlock, promptsFor } from "./prompts";
import { detectInjection, type InjectionFlag } from "./injection";

const Field = <T extends z.ZodType>(value: T) =>
  z.object({ value: value.nullable(), confidence: z.number().min(0).max(1), sourceQuote: z.string() });
export type Field<T> = { value: T | null; confidence: number; sourceQuote: string };

export const BriefFields = z.object({
  title: Field(z.string()),
  classRef: Field(z.string()), // as written, e.g. "Grade 7-B"
  subject: Field(z.string()),
  dueAt: Field(z.string()), // ISO 8601 with offset
  instructions: Field(z.string()),
  deliverables: Field(z.array(z.string())),
  maxMarks: Field(z.number()),
  submissionFormat: Field(z.string()),
});
export const PolicyFields = z.object({
  title: Field(z.string()),
  effectiveFrom: Field(z.string()),
  rules: z.array(Field(z.object({ topic: z.string(), text: z.string() }))),
});
export const TimetableFields = z.object({
  classRef: Field(z.string()),
  slots: z.array(Field(z.object({
    day: z.string(), start: z.string(), end: z.string(), subject: z.string(),
    teacherRef: z.string().optional(), roomRef: z.string().optional(),
  }))),
});

const SCHEMAS = { brief: BriefFields, policy: PolicyFields, timetable: TimetableFields };
export type DocKind = keyof typeof SCHEMAS;
type FieldsOf<K extends DocKind> = z.infer<(typeof SCHEMAS)[K]>;

export type Ambiguity = {
  field: string;
  reason: "missing" | "low_confidence" | "quote_not_found" | "unknown_class" | "not_your_class" | "past_date" | "bad_date" | "bad_value" | "injection" | "truncated"
    | "ambiguous_date" | "class_mismatch" | "poor_scan"; // the last three come from the brief parser
  question: string;
  quote?: string;
};

export type Extraction<K extends DocKind> = {
  kind: K;
  fields: FieldsOf<K>;
  ambiguities: Ambiguity[];
  injection: InjectionFlag[];
  promptVersion: string;
  model: string;
  runId?: string;
};

export type SchoolContext = {
  now: Date;
  timezone?: string;
  knownClasses: string[]; // labels as stored, e.g. ["7-B", "8-A"]
  actorClasses?: string[]; // classes the uploading teacher teaches; absent = admin
};

const MAX_DOC_CHARS = 60_000;

export async function extractDocument<K extends DocKind>(
  client: ModelClient,
  args: { kind: K; text: string; school: SchoolContext; schoolId?: string; correlationId: string; promptVersion?: string },
): Promise<Extraction<K>> {
  const prompts = promptsFor(args.promptVersion);
  const text = args.text.slice(0, MAX_DOC_CHARS);
  const input = { kind: args.kind, text, now: args.school.now.toISOString(), timezone: args.school.timezone ?? "Asia/Kolkata" };
  // No tools are ever passed on extraction calls, so injected text has nothing to call.
  const out = await client.complete({
    task: `extract_${args.kind}`, tier: "smart", promptVersion: prompts.version, system: prompts.extract.system,
    user: `Document type: ${args.kind}. Today is ${input.now}, timezone ${input.timezone}. Resolve relative dates against today. ` +
      `Write dates as ISO 8601 with the timezone offset (e.g. 2026-12-12T17:00:00+05:30), or YYYY-MM-DD when no time is given.\n\n${dataBlock("document", text)}`,
    schema: SCHEMAS[args.kind] as unknown as z.ZodType<FieldsOf<K>>, input, schoolId: args.schoolId, correlationId: args.correlationId, maxTokens: 3000,
  });
  const injection = detectInjection(text);
  const ambiguities: Ambiguity[] = [...validate(args.kind, out.data, text, args.school), ...injection.map((f) => ({
    field: "document", reason: "injection" as const, quote: f.quote,
    question: "This document contains text that reads like an instruction to the system. It was ignored. Please check it.",
  }))];
  if (args.text.length > MAX_DOC_CHARS) ambiguities.push({ field: "document", reason: "truncated", question: `Only the first ${MAX_DOC_CHARS / 1000}k characters were read. Is anything important after that?` });
  return { kind: args.kind, fields: out.data, ambiguities, injection, promptVersion: prompts.version, model: out.model, runId: out.runId };
}

const REQUIRED: Record<DocKind, string[]> = { brief: ["title", "classRef", "dueAt", "instructions"], policy: ["title"], timetable: ["classRef"] };
const LABEL: Record<string, string> = { title: "title", classRef: "class", subject: "subject", dueAt: "due date", instructions: "instructions", deliverables: "what to hand in", maxMarks: "total marks", submissionFormat: "submission format", effectiveFrom: "start date" };

export function validate(kind: DocKind, fields: Record<string, unknown>, docText: string, school: SchoolContext): Ambiguity[] {
  const out: Ambiguity[] = [];
  const doc = norm(docText);
  const check = (name: string, f: Field<unknown>) => {
    const label = LABEL[name] ?? name;
    if (f.value === null || f.value === "" || (Array.isArray(f.value) && f.value.length === 0)) {
      if (REQUIRED[kind].includes(name)) out.push({ field: name, reason: "missing", question: `The document doesn't say the ${label}. What should it be?` });
      return;
    }
    if (!f.sourceQuote || !doc.includes(norm(f.sourceQuote)) || !supports(name, f.value, f.sourceQuote)) {
      out.push({ field: name, reason: "quote_not_found", question: `I couldn't find where the document says the ${label}. Please confirm it.`, quote: f.sourceQuote || undefined });
    } else if (f.confidence < MIN_CONFIDENCE) {
      out.push({ field: name, reason: "low_confidence", question: `I'm not sure about the ${label}. Is it right?`, quote: f.sourceQuote });
    }
  };

  for (const [name, f] of Object.entries(fields)) {
    if (Array.isArray(f)) f.forEach((row, i) => check(`${name}[${i}]`, row as Field<unknown>));
    else check(name, f as Field<unknown>);
  }

  const classRef = (fields.classRef as Field<string> | undefined)?.value;
  if (classRef) {
    const match = school.knownClasses.find((c) => classKey(c) === classKey(classRef));
    if (!match) out.push({ field: "classRef", reason: "unknown_class", question: `There is no class "${classRef}" in this school. Which class is it for?` });
    else if (school.actorClasses && !school.actorClasses.some((c) => classKey(c) === classKey(match))) {
      out.push({ field: "classRef", reason: "not_your_class", question: `You don't teach ${match}. Which of your classes is it for?` });
    }
  }
  const due = (fields.dueAt as Field<string> | undefined)?.value;
  if (due) {
    const when = dueCheck(due, school);
    if (when === "bad") out.push({ field: "dueAt", reason: "bad_date", question: `I couldn't read the due date "${due}". When is it due?` });
    else if (when === "past") out.push({ field: "dueAt", reason: "past_date", question: `The due date ${due.slice(0, 10)} is in the past. What is the right date?` });
  }
  const marks = (fields.maxMarks as Field<number> | undefined)?.value;
  if (marks !== null && marks !== undefined && (marks <= 0 || marks > 1000)) out.push({ field: "maxMarks", reason: "bad_value", question: `Total marks ${marks} looks wrong. What is it?` });
  return out;
}

// Date-only values compare by calendar day in the school's timezone; timed values must carry an offset,
// because a bare "2026-12-12T17:00" would be read as UTC and "05/12/2026" is ambiguous.
export function dueCheck(due: string, school: SchoolContext): "ok" | "past" | "bad" {
  if (/^\d{4}-\d{2}-\d{2}$/.test(due)) {
    // Date.parse rolls 2026-02-31 over to March, so round-trip it to catch impossible dates
    if (Number.isNaN(Date.parse(due)) || new Date(`${due}T00:00:00Z`).toISOString().slice(0, 10) !== due) return "bad";
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: school.timezone ?? "Asia/Kolkata" }).format(school.now);
    return due < today ? "past" : "ok";
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(due) || Number.isNaN(Date.parse(due))) return "bad";
  return Date.parse(due) < school.now.getTime() ? "past" : "ok";
}

// The quote has to back the value it is attached to, not just exist somewhere in the document.
function supports(name: string, value: unknown, quote: string): boolean {
  if (quote.trim().length < 2) return false;
  if (typeof value === "number") return digits(quote).includes(String(value));
  if (name === "classRef" && typeof value === "string") {
    // "7-B" must appear as its own token: "Class 17-B" does not back "7-B"
    const key = classKey(value);
    return !!key && new RegExp(`(^|[^0-9a-z])${key.split("").join("[^0-9a-z]*")}($|[^0-9a-z])`).test(quote.toLowerCase());
  }
  // titles, subjects and the deliverables list are naturally paraphrased: one shared word is enough
  if ((["title", "subject"].includes(name) && typeof value === "string") || name === "deliverables" || /^deliverables\[/.test(name)) {
    const words = (Array.isArray(value) ? value.join(" ") : String(value)).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
    const q = quote.toLowerCase();
    const stem = name === "title" || name === "subject" ? (w: string) => w : (w: string) => w.slice(0, 4); // "labelled" ~ "label"
    return words.length === 0 || words.some((w) => q.includes(stem(w)));
  }
  // Free text the teacher will publish: most of its words must be in the quote, or a harmless quote could back
  // instructions the document never gave.
  if (["instructions", "submissionFormat"].includes(name)) {
    const words = String(value).toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
    const q = quote.toLowerCase();
    return words.length === 0 || words.filter((w) => q.includes(w)).length / words.length >= 0.6;
  }
  return true;
}
const digits = (s: string) => asciiDigits(s).match(/\d+(?:\.\d+)?/g) ?? ([] as string[]);

const norm = (s: string) => s.toLowerCase().replace(/[*_`#>|]/g, "").replace(/\s+/g, " ").trim();
// "Grade 7-B", "class 7 B", "7b" -> "7b"
export const classKey = (s: string) => s.toLowerCase().replace(/\b(grade|class|std|standard|section)\b/g, "").replace(/[^a-z0-9]/g, "");

// Text for PDFs, DOCX and images via Workers AI toMarkdown; plain text and CSV are decoded directly.
export type WorkersAI = {
  run(model: string, input: unknown): Promise<unknown>;
  toMarkdown(doc: { name: string; blob: Blob }): Promise<{ format: string; data?: string; error?: string }>;
};

export async function toText(ai: WorkersAI, file: { name: string; mime: string; bytes: ArrayBuffer }, meta: AiMeta): Promise<string> {
  if (/^text\/|csv|json/.test(file.mime)) return new TextDecoder().decode(file.bytes);
  return runAi("to_markdown", "toMarkdown", meta, async () => {
    const res = await ai.toMarkdown({ name: file.name, blob: new Blob([file.bytes], { type: file.mime }) });
    // an unreadable file is permanent: the caller asks the user for another format instead of retrying
    if (res.format === "error" || !res.data?.trim()) throw new ValidationError("unreadable_file", { mime: file.mime });
    const text = documentText(res.data);
    if (!text.replace(/^### Page \d+$/gm, "").trim()) throw new ValidationError("unreadable_file", { mime: file.mime });
    return text;
  });
}

// toMarkdown wraps a PDF in the file name, a metadata block and a "Contents" heading: none of it is the document's.
function documentText(md: string): string {
  const wrapper = /^\s*# [^\n]*\n+## Metadata\n[\s\S]*?\n## Contents[ \t]*(?:\n|$)/.exec(md);
  if (!wrapper?.[0].includes("PDFFormatVersion")) return md;
  const body = md.slice(wrapper[0].length);
  // A lone page heading says nothing; with several, they name the sections a teacher picks from.
  const pages = body.match(/^### Page \d+$/gm)?.length ?? 0;
  return (pages > 1 ? body : body.replace(/^### Page \d+$/m, "")).trim();
}
