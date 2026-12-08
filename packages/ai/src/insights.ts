// Classroom understanding per assignment (plan decision 5). Backend gathers evidence (doubts, doubt messages,
// blocked work, revision feedback, late or missing submissions); the model groups students by shared difficulty.
// The model sees students as S1..Sn and evidence as E1..En, never names or real ids, and code maps the answer
// back. A student stays in a group only with their own evidence in that group, so every named student has
// evidence by construction. Results are cached by a hash of the evidence and the prompt version.
import { z } from "zod";
import { eq } from "drizzle-orm";
import type { DB } from "@hallpass/db";
import { assignmentInsights } from "@hallpass/db/schema";
import type { ModelClient, RunSink } from "./client";
import { dataBlock } from "./prompts";
import { INSIGHT } from "./prompts/insight";
import { detectInjection } from "./injection";
import { normalize, unsafeForParents } from "./teacher-text";
import { unsupportedNumbers } from "./generate";
import { style } from "./style";

export type InsightEvidence = {
  id: string; // doubt, doubt message, work item or feedback id
  studentId: string;
  kind: "doubt" | "doubt_message" | "blocked" | "revision" | "late" | "missing";
  by?: "student" | "teacher"; // who wrote the text; a teacher's reply or revision note never "confirms" a difficulty
  questionRef?: string | null; // "Q3"
  text?: string | null; // what the student or teacher wrote: untrusted
  at?: string;
  rev?: string; // changes when the record does (a doubt's state, a new reply): part of the hash, never sent to the model
};
export type InsightInput = {
  assignmentId: string;
  schoolId: string;
  assignmentTitle: string;
  students: { id: string; name: string }[]; // the class roster, used to map back and to scrub names from text
  evidence: InsightEvidence[];
};
export type InsightGroup = {
  issue: string;
  questionRef?: string;
  students: { id: string; name: string }[];
  evidenceIds: string[];
  basis: "confirmed" | "inferred";
};
export type Insight = {
  summary: string;
  groups: InsightGroup[];
  evidenceHash: string;
  evidenceCount: number;
  model: string;
  promptVersion: string;
  cacheHit: boolean;
};
export type InsightCache = {
  get(assignmentId: string): Promise<Insight | null>;
  put(input: InsightInput, insight: Insight): Promise<void>;
};

export const INSIGHT_MAX_EVIDENCE = 200;
const KINDS = new Set(["doubt", "doubt_message", "blocked", "revision", "late", "missing"]);
const STUDENT_SAID = new Set(["doubt", "doubt_message"]);

const Out = z.object({
  summary: z.string().max(600),
  groups: z.array(z.object({
    issue: z.string().max(200),
    questionRef: z.string().max(20).optional(),
    students: z.array(z.string().max(8)).max(INSIGHT_MAX_EVIDENCE),
    evidence: z.array(z.string().max(8)).max(INSIGHT_MAX_EVIDENCE),
    basis: z.enum(["confirmed", "inferred"]),
  })).max(8),
});

async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Names of anyone on the roster are removed from evidence text, as are contact details and links.
export function scrub(text: string, nameWords: string[]): string {
  let t = normalize(text).replace(/\s+/g, " ").trim().slice(0, 300);
  for (const w of nameWords) t = t.replace(new RegExp(`(^|[^\\p{L}\\p{M}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^\\p{L}\\p{M}])`, "giu"), "$1[student]");
  for (const bad of unsafeForParents(t)) t = t.split(bad).join("[removed]");
  return t;
}

// evidence text that reads like an instruction is shown to the model as removed, never as an order
export const safeText = (t: string) => (detectInjection(t).length ? "[removed: reads like an instruction]" : t);

// Evidence about students on this roster, one item per id (the last wins), newest last, capped. The hash and the
// facts are built from this same list.
function usable(input: InsightInput): InsightEvidence[] {
  const roster = new Set(input.students.map((s) => s.id));
  const byId = new Map<string, InsightEvidence>();
  for (const e of input.evidence) if (roster.has(e.studentId) && KINDS.has(e.kind)) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => (a.at ?? "").localeCompare(b.at ?? "") || a.id.localeCompare(b.id)).slice(-INSIGHT_MAX_EVIDENCE);
}
const QUESTION_REF = /^Q?\.?\s?\d{1,3}[a-z]?$/i; // "Q3", "3", "Q12b": nothing else reaches the prompt

export function insightFacts(input: InsightInput) {
  const roster = new Map(input.students.map((s) => [s.id, s]));
  const nameWords = [...new Set(input.students.flatMap((s) => normalize(s.name).toLowerCase().match(/[\p{L}\p{M}]{2,}/gu) ?? []))];
  const evidence = usable(input);
  const sLabel = new Map<string, string>();
  for (const e of evidence) if (!sLabel.has(e.studentId)) sLabel.set(e.studentId, `S${sLabel.size + 1}`);
  const items = evidence.map((e, i) => ({
    id: `E${i + 1}`,
    student: sLabel.get(e.studentId)!,
    kind: e.kind,
    ...(e.questionRef && QUESTION_REF.test(e.questionRef.trim()) ? { questionRef: e.questionRef.trim() } : {}),
    ...(e.text?.trim() ? { text: safeText(scrub(e.text, nameWords)) } : {}),
    by: e.by === "teacher" ? ("teacher" as const) : ("student" as const),
  }));
  const counts = { students: sLabel.size, evidence: items.length, doubts: evidence.filter((e) => e.kind === "doubt").length };
  return {
    facts: { assignment: normalize(input.assignmentTitle).slice(0, 100), counts, items },
    byLabel: new Map([...sLabel].map(([id, label]) => [label, roster.get(id)!])),
    evidence: new Map(items.map((it, i) => [it.id, { ...it, realId: evidence[i]!.id }])),
  };
}

// Everything the output depends on: the usable evidence and the roster entries of the students in it (a rename or a
// student leaving the class regenerates), the title and the prompt version.
export async function evidenceHash(input: InsightInput): Promise<string> {
  const ev = usable(input);
  const ids = new Set(ev.map((e) => e.studentId));
  const roster = input.students.filter((s) => ids.has(s.id)).map((s) => [s.id, s.name]).sort((a, b) => a[0]!.localeCompare(b[0]!));
  const key = ev.map((e) => [e.id, e.studentId, e.kind, e.by ?? "student", e.questionRef ?? "", e.text ?? "", e.rev ?? ""]);
  return sha256(JSON.stringify([INSIGHT.version, input.assignmentTitle, roster, key]));
}

// Backend's evidence records (GET /api/assignments/:id/evidence) as this generator's input. Backend's "stale" check,
// the insight batch and the generator all go through here and evidenceHash, so the stored hash and the current one
// are computed the same way.
export type EvidenceRecord = {
  id: string; studentId: string; kind: InsightEvidence["kind"]; by: "student" | "teacher";
  questionRef?: string | null; text?: string; state?: string; messageIds?: string[];
};
export function insightInputFromEvidence(a: {
  assignmentId: string; schoolId: string; assignmentTitle: string; students: { id: string; name: string }[]; items: readonly EvidenceRecord[];
}): InsightInput {
  return {
    assignmentId: a.assignmentId, schoolId: a.schoolId, assignmentTitle: a.assignmentTitle, students: a.students,
    evidence: a.items.map((i) => ({
      id: i.id, studentId: i.studentId, kind: i.kind, by: i.by, questionRef: i.questionRef ?? null, text: i.text ?? null,
      rev: `${i.state ?? ""}:${i.messageIds?.length ?? 0}`,
    })),
  };
}
export const insightEvidenceHash = (a: Parameters<typeof insightInputFromEvidence>[0]) => evidenceHash(insightInputFromEvidence(a));

export async function assignmentInsight(
  client: ModelClient, input: InsightInput,
  meta: { correlationId: string; sink?: RunSink; cache?: InsightCache },
): Promise<Insight> {
  const hash = await evidenceHash(input);
  const cached = await meta.cache?.get(input.assignmentId);
  if (cached && cached.evidenceHash === hash) {
    await meta.sink?.({ id: crypto.randomUUID(), schoolId: input.schoolId, correlationId: meta.correlationId, task: "assignment_insight", model: "cache", promptVersion: INSIGHT.version, ok: true, cacheHit: true, costUsd: 0, latencyMs: 0, at: new Date() });
    return { ...cached, cacheHit: true };
  }
  const { facts, byLabel, evidence } = insightFacts(input);
  const base = { evidenceHash: hash, evidenceCount: facts.items.length, promptVersion: INSIGHT.version, cacheHit: false };
  if (!facts.items.length) return { ...base, summary: "No difficulties reported for this assignment yet.", groups: [], model: "none" };

  const out = await client.complete({
    task: "assignment_insight", tier: "fast", promptVersion: INSIGHT.version, system: INSIGHT.system,
    user: `Evidence:\n${dataBlock("evidence", JSON.stringify(facts))}`,
    schema: Out, input: facts, schoolId: input.schoolId, correlationId: meta.correlationId, maxTokens: 1500,
  });

  const groups = checkGroups(out.data.groups, byLabel, evidence, facts);
  const insight: Insight = { ...base, summary: checkSummary(out.data.summary, facts, byLabel, groups), groups, model: out.model };
  await meta.cache?.put(input, insight);
  return insight;
}

type Ev = ReturnType<typeof insightFacts>["evidence"];
// Every claim is re-checked in code: unknown labels go, a student stays only with their own evidence in the group,
// a group with nobody left is dropped, "confirmed" needs something a student wrote, a question ref must be in the
// group's evidence.
export function checkGroups(raw: z.infer<typeof Out>["groups"], byLabel: Map<string, { id: string; name: string }>, evidence: Ev, facts: ReturnType<typeof insightFacts>["facts"]): InsightGroup[] {
  const known = JSON.stringify({ counts: facts.counts, questions: facts.items.map((i) => i.questionRef ?? "") });
  const groups: InsightGroup[] = [];
  for (const g of raw) {
    const ev = [...new Set(g.evidence)].map((id) => evidence.get(id)).filter((e): e is NonNullable<typeof e> => !!e);
    const labels = [...new Set(g.students)].filter((s) => byLabel.has(s) && ev.some((e) => e.student === s));
    const kept = ev.filter((e) => labels.includes(e.student));
    if (!labels.length || !kept.length) continue;
    // "confirmed" only when every student in the group said it themselves (their own words, not removed text)
    const saidBy = (label: string) => kept.some((e) => e.student === label && STUDENT_SAID.has(e.kind) && e.by === "student" && e.text && !e.text.startsWith("[removed"));
    const refs = new Set(kept.map((e) => e.questionRef).filter(Boolean));
    // an issue with a number the facts don't have is replaced by a neutral one
    const issue = unsupportedNumbers(g.issue, known).length ? (g.questionRef && refs.has(g.questionRef) ? `A shared difficulty with ${g.questionRef}` : "A shared difficulty") : g.issue;
    groups.push({
      issue: style(issue.replace(/\bS\d+\b/g, "a student").replace(/\bE\d+\b/g, "")).text,
      ...(g.questionRef && refs.has(g.questionRef) ? { questionRef: g.questionRef } : {}),
      students: labels.map((s) => byLabel.get(s)!),
      evidenceIds: kept.map((e) => e.realId),
      basis: g.basis === "confirmed" && labels.every(saidBy) ? "confirmed" : "inferred",
    });
  }
  return groups;
}

// The summary may use only counts from the facts and student labels that exist; labels become names. Anything
// else gets a plain summary built from the checked groups.
export function checkSummary(summary: string, facts: ReturnType<typeof insightFacts>["facts"], byLabel: Map<string, { id: string; name: string }>, groups: InsightGroup[]): string {
  const counts = JSON.stringify({ ...facts.counts, groups: groups.map((g) => g.students.length), groupCount: groups.length, questions: facts.items.map((i) => i.questionRef ?? "") });
  // only students in a checked group may be named
  const inGroups = new Set(groups.flatMap((g) => g.students.map((s) => s.id)));
  const labels = summary.match(/\bS\d+\b/g) ?? [];
  const ok = summary.trim() && !unsupportedNumbers(summary, counts).length && labels.every((l) => byLabel.has(l) && inGroups.has(byLabel.get(l)!.id)) && !/\bE\d+\b/.test(summary);
  if (!ok) return plainSummary(groups);
  return style(summary.replace(/\bS\d+\b/g, (l) => byLabel.get(l)!.name)).text;
}

export function plainSummary(groups: InsightGroup[]): string {
  if (!groups.length) return "No shared difficulty stands out yet.";
  return groups.map((g) => `${g.students.length} ${g.students.length === 1 ? "student" : "students"}: ${g.issue}${g.questionRef ? ` (${g.questionRef})` : ""}`).join(" ");
}

// Cache in D1: one row per assignment, replaced when the evidence changes.
export function d1InsightCache(db: DB): InsightCache {
  return {
    async get(assignmentId) {
      const row = await db.query.assignmentInsights.findFirst({ where: eq(assignmentInsights.assignmentId, assignmentId) });
      return row ? { ...(row.payload as Insight), evidenceHash: row.evidenceHash } : null;
    },
    async put(input, insight) {
      const row = { assignmentId: input.assignmentId, schoolId: input.schoolId, evidenceHash: insight.evidenceHash, evidenceCount: insight.evidenceCount, payload: insight, model: insight.model, promptVersion: insight.promptVersion, generatedAt: new Date() };
      await db.insert(assignmentInsights).values(row).onConflictDoUpdate({ target: assignmentInsights.assignmentId, set: row });
    },
  };
}
