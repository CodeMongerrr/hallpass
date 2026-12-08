// Test paper questions from teaching material (#82). The caller passes only sections the teacher chose and may read.
// The model drafts; code checks every question against its source and flags what a teacher must look at (a quote not
// in the section, a key it can't confirm, an option list with no single right answer, a number the material doesn't
// have). Flagged questions are kept, not dropped: the teacher decides. Nothing here publishes anything.
import { z } from "zod";
import type { ModelClient } from "./client";
import { dataBlock } from "./prompts";
import { PAPER } from "./prompts/paper";
import { asciiDigits } from "./generate";
import { detectInjection } from "./injection";
import { normalize } from "./teacher-text";

export type QuestionType = "mcq" | "true_false" | "fill" | "short" | "long";
export const QUESTION_TYPES: QuestionType[] = ["mcq", "true_false", "fill", "short", "long"];
export type PaperSection = { ref: string; title: string; heading: string; text: string }; // ref: the caller's "<documentId>:<sectionId>"
export type QuestionFlag = "source_not_found" | "unverified_key" | "ambiguous_options" | "answer_not_an_option" | "unsupported_number" | "empty_answer" | "marks_adjusted";
export type DraftQuestion = {
  type: QuestionType; prompt: string; options?: string[]; answer: string; rubric?: string; marks: number;
  difficulty: "easy" | "medium" | "hard"; tests: string; source: { ref: string; quote: string } | null; flags: QuestionFlag[];
};
export type DraftResult = { questions: DraftQuestion[]; withheld: number; source: "model" | "none"; promptVersion: string; model: string };

export const MAX_DRAFT = 20; // questions per request: generation stays bounded
const MAX_SECTION_CHARS = 3200;
const MAX_SECTIONS = 8;

const Out = z.object({
  questions: z.array(z.object({
    ref: z.string().max(10), quote: z.string().max(400),
    type: z.enum(["mcq", "true_false", "fill", "short", "long"]),
    prompt: z.string().max(800), options: z.array(z.string().max(200)).max(6).optional(), answer: z.string().max(1500), rubric: z.string().max(600).optional(),
    marks: z.number(), difficulty: z.enum(["easy", "medium", "hard"]), tests: z.string().max(120),
  })).max(MAX_DRAFT),
});

const squash = (s: string) => normalize(s).toLowerCase().replace(/[*_`#>|]/g, "").replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();
const words = (s: string) => squash(s).match(/[\p{L}\p{N}]+/gu) ?? [];
const nums = (s: string) => (asciiDigits(normalize(s)).match(/\d+(?:[.,:\/-]\d+)*/g) ?? []).map((t) => t.replace(/,/g, ""));

// Code checks for one drafted question against the section it cites.
export function checkQuestion(q: Omit<DraftQuestion, "flags" | "source">, section: PaperSection | undefined, quote: string): DraftQuestion {
  const flags: QuestionFlag[] = [];
  const text = section ? squash(section.text) : "";
  const found = !!section && squash(quote).split(" ").length >= 4 && text.includes(squash(quote));
  if (!found) flags.push("source_not_found");
  const options = q.type === "mcq" ? (q.options ?? []).map((o) => o.trim()).filter(Boolean) : undefined;
  let answer = q.answer.trim();
  if (q.type === "true_false") answer = /^(true|false)$/i.test(answer) ? answer.toLowerCase() : answer;
  if (!answer && !(q.type === "long" && q.rubric?.trim())) flags.push("empty_answer");
  if (options) {
    const keys = options.map(squash);
    if (options.length < 3 || new Set(keys).size !== keys.length) flags.push("ambiguous_options");
    if (keys.filter((k) => k === squash(answer)).length !== 1) flags.push("answer_not_an_option");
  }
  if (q.type === "true_false" && !/^(true|false)$/.test(answer)) flags.push("empty_answer");
  // a key for mcq or fill must be in the material; true/false and written answers are for the teacher to judge
  if (found && (q.type === "mcq" || q.type === "fill")) {
    const need = words(answer).filter((w) => w.length > 3 || /\d/.test(w));
    const have = new Set(words(section!.text));
    if (need.length && need.filter((w) => have.has(w)).length / need.length < 0.6) flags.push("unverified_key");
  }
  if (section) {
    const haveNums = new Set(nums(section.text));
    // the prompt and the key only: wrong options may carry other numbers on purpose
    if ([...nums(q.prompt), ...nums(answer)].some((n) => !haveNums.has(n))) flags.push("unsupported_number");
  }
  let marks = Math.round(q.marks);
  if (!Number.isFinite(marks) || marks < 1 || marks > 20) { marks = Math.min(20, Math.max(1, Number.isFinite(marks) ? marks : 1)); flags.push("marks_adjusted"); }
  return { ...q, answer, options, marks, rubric: q.rubric?.trim() || undefined, source: found ? { ref: section!.ref, quote: quote.trim() } : null, flags: [...new Set(flags)] };
}

export async function draftQuestions(
  client: ModelClient,
  input: { sections: PaperSection[]; mix: Partial<Record<QuestionType, number>>; marksEach?: Partial<Record<QuestionType, number>>; avoid?: string[] },
  meta: { correlationId: string; schoolId?: string },
): Promise<DraftResult> {
  const usable = input.sections.filter((s) => !detectInjection(`${s.title}\n${s.heading}\n${s.text}`).some((f) => f.strong));
  const withheld = input.sections.length - usable.length; // reads like an instruction to the system: never sent
  const base = { promptVersion: PAPER.version, model: "none", withheld };
  const want = Object.fromEntries(QUESTION_TYPES.map((t) => [t, Math.max(0, Math.min(MAX_DRAFT, Math.round(input.mix[t] ?? 0)))])) as Record<QuestionType, number>;
  const total = Object.values(want).reduce((a, b) => a + b, 0);
  if (!usable.length || !total || total > MAX_DRAFT) return { ...base, questions: [], source: "none" };

  const labelled = usable.slice(0, MAX_SECTIONS).map((s, i) => ({ label: `R${i + 1}`, s }));
  const ask = QUESTION_TYPES.filter((t) => want[t]).map((t) => `${want[t]} ${t}${input.marksEach?.[t] ? ` (${input.marksEach[t]} marks each)` : ""}`).join(", ");
  const user = `Write: ${ask}.\n${input.avoid?.length ? `Already in the paper:\n${dataBlock("existing", input.avoid.slice(0, 40).map((p) => `- ${p.slice(0, 160)}`).join("\n"))}\n` : ""}Sections:\n${labelled
    .map(({ label, s }) => dataBlock(`${label} | ${s.title.slice(0, 120)} | ${s.heading.slice(0, 120)}`, s.text.slice(0, MAX_SECTION_CHARS))).join("\n")}`;
  let out: z.infer<typeof Out>;
  let model = "none";
  try {
    const r = await client.complete({
      task: "draft_paper", tier: "smart", promptVersion: PAPER.version, system: PAPER.system, user, schema: Out,
      input: { mix: want, sections: labelled.map(({ label, s }) => ({ label, title: s.title, heading: s.heading })) },
      schoolId: meta.schoolId, correlationId: meta.correlationId, maxTokens: 4000,
    });
    out = r.data;
    model = r.model;
  } catch {
    return { ...base, questions: [], source: "none" }; // model down or over budget: the manual editor still works
  }
  const byLabel = new Map(labelled.map(({ label, s }) => [label, s]));
  const left = { ...want };
  const avoid = new Set((input.avoid ?? []).map(squash));
  const questions: DraftQuestion[] = [];
  for (const q of out.questions) {
    if (left[q.type] <= 0 || avoid.has(squash(q.prompt)) || !q.prompt.trim()) continue; // the mix asked for, no repeats
    left[q.type]--;
    avoid.add(squash(q.prompt)); // the same prompt twice in one reply is one question
    const marks = input.marksEach?.[q.type] ?? q.marks;
    const { ref, quote, ...rest } = q;
    questions.push(checkQuestion({ ...rest, prompt: q.prompt.trim(), tests: q.tests.trim(), marks }, byLabel.get(ref.trim().toUpperCase()), quote));
  }
  return { ...base, model, questions, source: "model" };
}
