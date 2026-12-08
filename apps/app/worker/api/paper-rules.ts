// Test paper rules shared by the Worker and the editor (#82): what blocks publishing, and the student copy. No imports,
// so the page can show the same problems the server will refuse on.
export type PaperQuestionType = "mcq" | "true_false" | "fill" | "short" | "long";
export type PaperQuestion = {
  id: string; type: PaperQuestionType; prompt: string; options?: string[]; answer: string; rubric?: string; marks: number;
  difficulty: "easy" | "medium" | "hard"; tests: string;
  source: { documentId: string; sectionId: number; heading: string; quote: string } | null; // null: written by hand, or its quote wasn't found
  flags: string[]; // from drafting: source_not_found, unverified_key, ambiguous_options, ... the teacher clears them by editing
};
export type PaperProblem = { questionId: string | null; problem: string };

export const MAX_QUESTIONS = 60;
const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

// Everything that stops a paper going to students. Flags from drafting are warnings, not blocks, once the teacher saves.
export function paperProblems(questions: PaperQuestion[], totalMarks: number): PaperProblem[] {
  const out: PaperProblem[] = [];
  if (!questions.length) out.push({ questionId: null, problem: "Add at least one question." });
  if (questions.length > MAX_QUESTIONS) out.push({ questionId: null, problem: `A paper can have at most ${MAX_QUESTIONS} questions.` });
  questions.forEach((q, i) => {
    const n = `Question ${i + 1}`;
    if (!q.prompt.trim()) out.push({ questionId: q.id, problem: `${n} has no question text.` });
    if (!Number.isInteger(q.marks) || q.marks < 1 || q.marks > 100) out.push({ questionId: q.id, problem: `${n} needs whole marks from 1 to 100.` });
    if (q.type === "mcq") {
      const opts = (q.options ?? []).map(norm).filter(Boolean);
      if (opts.length < 2) out.push({ questionId: q.id, problem: `${n} needs at least two options.` });
      else if (new Set(opts).size !== opts.length) out.push({ questionId: q.id, problem: `${n} has two options that are the same.` });
      if (opts.filter((o) => o === norm(q.answer)).length !== 1) out.push({ questionId: q.id, problem: `${n}: the answer must be exactly one of the options.` });
    } else if (q.type === "true_false") {
      if (!["true", "false"].includes(norm(q.answer))) out.push({ questionId: q.id, problem: `${n}: choose true or false as the answer.` });
    } else if (!q.answer.trim() && !(q.type === "long" && q.rubric?.trim())) {
      out.push({ questionId: q.id, problem: `${n} has no answer${q.type === "long" ? " or rubric" : ""}.` });
    }
  });
  const sum = questions.reduce((a, q) => a + (Number.isFinite(q.marks) ? q.marks : 0), 0);
  if (sum !== totalMarks) out.push({ questionId: null, problem: `The questions add up to ${sum} marks; the paper is out of ${totalMarks}.` });
  return out;
}

// What students get: prompts, options and marks only. Never the answer, rubric, source or flags.
export function studentPaper(p: { title: string; durationMin: number; totalMarks: number; questions: PaperQuestion[] }): string {
  const lines = [`${p.title}`, `Time: ${p.durationMin} minutes · Total: ${p.totalMarks} marks`, ""];
  p.questions.forEach((q, i) => {
    lines.push(`${i + 1}. ${q.prompt.trim()} (${q.marks} mark${q.marks === 1 ? "" : "s"})`);
    if (q.type === "mcq") (q.options ?? []).map((o) => o.trim()).filter(Boolean).forEach((o, k) => lines.push(`   ${String.fromCharCode(97 + k)}) ${o}`)); // the options paperProblems counted
    if (q.type === "true_false") lines.push("   True / False");
    lines.push("");
  });
  return lines.join("\n").trim();
}
