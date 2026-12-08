// Teaching actions from classroom understanding (#81): Plan a recap, Draft a reply, Suggest practice. Each is a DRAFT
// for the teacher; this code has no way to send or publish, and Backend's approval path decides what happens next.
// The model sees the group's issue, question reference, basis and what students wrote (names removed), never names or
// ids. Code checks every draft for judgements about students, names, grades and guessed gender before it is shown.
import { z } from "zod";
import type { ModelClient } from "./client";
import { dataBlock } from "./prompts";
import { TEACHING } from "./prompts/teaching";
import { normalize } from "./teacher-text";
import { GRADE_WORDS } from "./teacher-text";
import { safeText, scrub, type InsightEvidence, type InsightGroup } from "./insights";
import { style } from "./style";

export type TeachingKind = "recap" | "reply" | "practice";
export type TeachingInput = {
  kind: TeachingKind;
  assignmentTitle: string;
  subject?: string | null;
  group: InsightGroup; // from the stored, checked insight
  evidence: InsightEvidence[]; // Backend's records for the group's evidenceIds (only these are used)
  roster: { id: string; name: string }[]; // the class: names are removed from what students wrote
};
export type TeachingDraft = {
  kind: TeachingKind;
  source: "model" | "template" | "none"; // none: no safe draft (practice has no template)
  text?: string; // recap and reply
  questions?: { prompt: string; answer: string }[]; // practice
  audience: "teacher" | "group_students"; // who would see it once the teacher approves: a reply goes to the group
  basis: InsightGroup["basis"];
  uncertain: boolean; // inferred, or fewer than two records: show it as a suggestion to check
  evidenceIds: string[];
  unsupported: string[];
  promptVersion: string;
  model: string;
};

// Judgements about students that a draft must never make (#81: no guessing intent, identity or discipline).
// A teaching draft never changes logistics: a planted "tell the class it's cancelled" must not reach a draft.
const LOGISTICS = /\b(cancel(l?ed)?|postponed?|extended|no need to (submit|do)|deadline (is|has) (moved|changed)|holiday)\b/iu;
const JUDGEMENT = /\b(lazy|careless(ness)?|cheat(ed|ing)?|cop(y|ied|ying) from|plagiari[sz]|(didn'?t|did not) (try|bother|care)|not trying|not paying attention|inattentive|distracted|punish(ment)?|detention|weak student|slow learner|stupid|dumb|disappoint(ed|ing)?|warning|behaviou?r|discipline|attitude|irresponsible|no effort|poor effort)\b|लापरवाह|आलसी|नकल/iu;

// a draft about students never gives them a gender
// shortcut: duplicates part of assumptions() from #99 (generate.ts); use that once it is on main
const GENDERED = /\b(he|him|his|himself|she|her|hers|herself|boy|girl)\b/i;

const TextOut = z.object({ text: z.string().max(900) });
const PracticeOut = z.object({ questions: z.array(z.object({ prompt: z.string().max(400), answer: z.string().max(300) })).min(1).max(5) });

export async function draftTeachingAction(client: ModelClient, input: TeachingInput, meta: { correlationId: string; schoolId?: string }): Promise<TeachingDraft> {
  const { group, kind } = input;
  const ids = new Set(group.evidenceIds);
  const nameWords = [...new Set(input.roster.flatMap((s) => normalize(s.name).toLowerCase().match(/[\p{L}\p{M}]{2,}/gu) ?? []))];
  const said = input.evidence
    .filter((e) => ids.has(e.id) && e.by !== "teacher" && e.text?.trim())
    .slice(0, 8)
    .map((e) => safeText(scrub(e.text!, nameWords)));
  const uncertain = group.basis === "inferred" || group.evidenceIds.length < 2;
  const facts = {
    kind, assignment: normalize(input.assignmentTitle).slice(0, 100), subject: input.subject ?? undefined,
    issue: group.issue, questionRef: group.questionRef, students: group.students.length, basis: group.basis, studentsWrote: said,
  };
  const base = {
    kind, audience: kind === "reply" ? "group_students" as const : "teacher" as const, basis: group.basis, uncertain,
    evidenceIds: group.evidenceIds, promptVersion: TEACHING.version,
  };
  const factsJson = JSON.stringify(facts);

  let note = "";
  let last: string[] = [];
  let model = "none";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = await client.complete({
        task: `teaching_${kind}`, tier: "fast", promptVersion: TEACHING.version, system: TEACHING.system,
        user: `${note}Draft kind: ${kind}\n${dataBlock("facts", factsJson)}`,
        schema: kind === "practice" ? PracticeOut : TextOut, input: facts, schoolId: meta.schoolId, correlationId: meta.correlationId, maxTokens: 700,
      });
      model = out.model;
      if (kind === "practice") {
        const qs = (out.data as unknown as z.infer<typeof PracticeOut>).questions.map((q) => ({ prompt: style(q.prompt.trim()).text, answer: style(q.answer.trim()).text }));
        last = qs.flatMap((q) => teachingProblems(`${q.prompt} ${q.answer}`, factsJson, nameWords, "practice"));
        if (!last.length) return { ...base, source: "model", questions: qs, unsupported: [], model };
      } else {
        const text = (out.data as unknown as z.infer<typeof TextOut>).text.trim();
        last = text ? teachingProblems(text, factsJson, nameWords, kind) : ["empty draft"];
        if (!last.length) return { ...base, source: "model", text: style(text).text, unsupported: [], model };
      }
      note = `Your last draft had ${last.map((u) => (u.startsWith("name:") ? "a student's name" : `"${u}"`)).join(", ")}, which is not allowed. Write it again without that.\n\n`;
    } catch {
      break; // model down or bad output: the template below
    }
  }
  const text = template(input);
  return text ? { ...base, source: "template", text, unsupported: last, model } : { ...base, source: "none", unsupported: last.length ? last : ["no draft"], model };
}

// What a draft may not contain. Practice questions may use numbers and made-up names (word problems), but never a
// classmate's name; recap and reply may only use names and numbers the facts give.
export function teachingProblems(text: string, factsJson: string, nameWords: string[], kind: TeachingKind): string[] {
  const t = normalize(text);
  const out: string[] = [];
  const j = t.match(JUDGEMENT);
  if (j) out.push(j[0]);
  const words = new Set(t.toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? []);
  for (const w of nameWords) if (w.length > 2 && words.has(w)) out.push(`name: ${w}`);
  const g0 = t.match(GENDERED);
  if (g0 && kind !== "practice") out.push(g0[0].toLowerCase()); // word problems may say "she"; a recap or reply may not
  if (kind !== "practice") {
    const g = t.match(GRADE_WORDS) ?? t.match(LOGISTICS);
    if (g) out.push(g[0]);
    // An explanation may use numbers and start sentences with verbs ("Divide by 100"); a capitalized word mid-sentence
    // that the facts don't have is likely an invented name.
    const known = new Set((factsJson.match(/[A-Za-z]+/g) ?? []).map((w) => w.toLowerCase()));
    for (const m of t.matchAll(/(?<![.!?:]\s*|^\s*)\b[A-Z][a-z]+\b/g)) if (!known.has(m[0].toLowerCase()) && !nameWords.includes(m[0].toLowerCase())) out.push(m[0]);
  }
  return [...new Set(out)];
}

function template(input: TeachingInput): string | null {
  const { group, kind } = input;
  const ref = group.questionRef ? `${group.questionRef}: ` : "";
  if (kind === "recap") return `Recap ${ref}${group.issue} Go over one worked example in the next lesson, then ask the class one quick question to check.`;
  if (kind === "reply") {
    const who = group.students.length > 1 ? "Some of you" : "You";
    if (group.basis === "inferred") return `${who} may still be working on this. If something is getting in the way, reply here and we can sort it out.`;
    return `${who} asked about ${ref}${group.issue} We'll go over it in the next lesson. If it's still unclear after that, ask again here.`;
  }
  return null; // practice questions need the model: none is better than a generic one
}
