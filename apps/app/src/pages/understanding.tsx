// Classroom understanding (plan decision 5): what the class finds hard on one assignment, in groups of named
// students, each backed by records the teacher can open. Inferred groups say so; they are a guess, not a fact.
// Real mode reads GET /api/assignments/:id/insight and /evidence (be/insights-api); demo builds both from the store.
import { useEffect, useState } from "react";
import { useStore, type State } from "../lib/store";
import { ApiProblem, DEMO, api } from "../lib/api";
import { ago } from "../lib/tracker";
import type { AssignmentEvidence, AssignmentInsight, EvidenceItem, InsightGroup, InsightPayload } from "../mocks/types";
import { Drawer, ProblemNotice, Tag } from "../ui/kit";

/** The model's payload is untrusted shape-wise: read it only if it looks right, otherwise say so. */
export function asPayload(p: unknown): InsightPayload | null {
  const x = p as InsightPayload | null;
  if (!x || typeof x.summary !== "string" || !Array.isArray(x.groups)) return null;
  return x.groups.every((g) => typeof g.issue === "string" && Array.isArray(g.evidenceIds) && (g.basis === "confirmed" || g.basis === "inferred")) ? x : null;
}

/** Demo: the same evidence the server would list, from the seeded doubts and work. */
function demoEvidence(s: State, assignmentId: string): AssignmentEvidence {
  const items: EvidenceItem[] = [
    ...s.doubts.filter((d) => d.assignmentId === assignmentId).map((d) => ({ kind: "doubt" as const, id: d.id, studentId: d.studentId, state: d.state, questionRef: d.questionRef, text: s.doubtMessages.find((m) => m.doubtId === d.id && !m.internal)?.body ?? "", messageIds: [] })),
    ...s.workItems.filter((w) => w.assignmentId === assignmentId && w.state === "blocked").map((w) => ({ kind: "blocked" as const, id: w.id, studentId: w.studentId, doubtId: null })),
    ...s.workItems.filter((w) => w.assignmentId === assignmentId && w.state === "revision_requested").map((w) => ({ kind: "revision" as const, id: w.id, studentId: w.studentId, submissionId: "", text: s.feedback.filter((f) => s.submissions.some((x) => x.id === f.submissionId && x.workItemId === w.id)).at(-1)?.body ?? "" })),
    ...s.workItems.filter((w) => w.assignmentId === assignmentId && w.state === "assigned").map((w) => ({ kind: "missing" as const, id: w.id, studentId: w.studentId })),
  ];
  return { assignmentId, classId: "", evidenceHash: `demo-${assignmentId}`, items };
}

function useInsight(assignmentId: string) {
  const s = useStore();
  const [real, setReal] = useState<{ insight: AssignmentInsight | null; evidence: AssignmentEvidence | null; error: ApiProblem | null; loaded: boolean }>({ insight: null, evidence: null, error: null, loaded: false });
  useEffect(() => {
    if (DEMO) return;
    let live = true;
    Promise.all([api<AssignmentInsight | null>(`/api/assignments/${assignmentId}/insight`), api<AssignmentEvidence>(`/api/assignments/${assignmentId}/evidence`)])
      .then(([insight, evidence]) => live && setReal({ insight, evidence, error: null, loaded: true }),
        (e) => live && setReal({ insight: null, evidence: null, error: e instanceof ApiProblem ? e : new ApiProblem("Couldn't load what the class finds hard.", 0, "internal"), loaded: true }));
    return () => { live = false; };
  }, [assignmentId, s.sync.at]);
  if (DEMO) return { insight: s.insights.find((i) => i.assignmentId === assignmentId) ?? null, evidence: demoEvidence(s, assignmentId), error: null, loaded: true };
  return real;
}

const LABEL: Record<EvidenceItem["kind"], string> = { doubt: "Doubt", blocked: "Said they're stuck", revision: "Sent back for revision", late: "Handed in late", missing: "Not handed in" };

function Evidence({ item, name }: { item: EvidenceItem | undefined; name: (id: string) => string }) {
  if (!item) return <p className="text-sm text-ink-2">This record is no longer in the evidence (it may have changed since the summary was written).</p>;
  return (
    <>
      <p className="text-xs text-ink-2">{LABEL[item.kind]} · {name(item.studentId)}{item.kind === "doubt" && item.questionRef ? ` · ${item.questionRef}` : ""}{item.kind === "late" ? ` · ${Math.round(item.minutesLate / 60)} h late` : ""}</p>
      {(item.kind === "doubt" || item.kind === "revision") && item.text && <p className="mt-1">“{item.text}”</p>}
    </>
  );
}

export function UnderstandingPanel({ assignmentId }: { assignmentId: string }) {
  const { insight, evidence, error, loaded } = useInsight(assignmentId);
  const [open, setOpen] = useState<InsightGroup | null>(null);
  if (error) return <div className="mb-6"><ProblemNotice compact problem={error} /></div>;
  if (!loaded || !insight) return null; // too little evidence yet; nothing to say is better than a guess
  const payload = asPayload(insight.payload);
  const byId = new Map((evidence?.items ?? []).map((i) => [i.id, i]));
  const name = (id: string) => insight.students[id] ?? "A student";
  return (
    <section aria-labelledby="insight-h" className="mb-6 rounded-lg border-2 border-ink bg-white p-5 shadow-slip">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="insight-h" className="text-lg font-extrabold">What the class finds hard</h2>
        <p className="text-xs text-ink-2">From {insight.evidenceCount} records · updated {ago(Date.parse(insight.generatedAt))}{insight.stale && " · new activity since, refreshing soon"}</p>
      </div>
      {!payload ? <p className="mt-2 text-ink-2">The summary for this assignment couldn't be read. The records are still on the board and in the Doubts tab.</p> : (
        <>
          <p className="mt-2 max-w-3xl">{payload.summary}</p>
          <ul className="mt-4 grid gap-3 md:grid-cols-2">
            {payload.groups.map((g, i) => {
              // Name only students who have a record behind this group (plan decision 5).
              const named = [...new Set(g.evidenceIds.map((id) => byId.get(id)?.studentId).filter((x): x is string => !!x))];
              return (
                <li key={i} className={g.basis === "inferred" ? "rounded-md border-2 border-dashed border-ink/50 p-4" : "rounded-md border-2 border-ink bg-bus-soft p-4"}>
                  <p className="flex flex-wrap items-center gap-2"><strong>{g.issue}</strong>{g.questionRef && <span className="text-sm text-ink-2">{g.questionRef}</span>}{g.basis === "inferred" && <Tag>inferred</Tag>}</p>
                  <p className="mt-2 text-sm"><span className="text-ink-2">{named.length} student{named.length === 1 ? "" : "s"}:</span> {named.map(name).join(", ") || "none with a record yet"}</p>
                  <button type="button" className="mt-2 min-h-11 text-sm font-semibold underline" onClick={() => setOpen(g)}>See the {g.evidenceIds.length} record{g.evidenceIds.length === 1 ? "" : "s"} behind this</button>
                </li>
              );
            })}
          </ul>
        </>
      )}
      <p className="mt-3 text-xs text-ink-2">Written by the model from doubts, stuck reports and feedback. It sees students only as numbers; names are added afterwards. Inferred groups are a guess from activity, not something a student said.</p>
      <Drawer open={!!open} onClose={() => setOpen(null)} title={open?.issue ?? ""}>
        {open && (
          <>
            {open.basis === "inferred" && <p className="mb-3 rounded-md border-2 border-dashed border-ink/50 p-3 text-sm">Inferred: these students haven't said they're struggling. The group comes from what they did or didn't do.</p>}
            <ol className="space-y-3">{open.evidenceIds.map((id) => <li key={id} className="rounded-md border-2 border-ink bg-white p-3"><Evidence item={byId.get(id)} name={name} /></li>)}</ol>
          </>
        )}
      </Drawer>
    </section>
  );
}
