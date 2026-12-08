// Classroom understanding (plan decision 5): what the class finds hard on one assignment, in groups of named
// students, each backed by records the teacher can open. Inferred groups say so; they are a guess, not a fact.
// Real mode reads GET /api/assignments/:id/insight and /evidence (be/insights-api); demo builds both from the store.
import { useEffect, useRef, useState } from "react";
import { useStore, type State } from "../lib/store";
import { ApiProblem, DEMO, api, mockRequest, useMutation } from "../lib/api";
import { ago } from "../lib/tracker";
import type { AssignmentEvidence, AssignmentInsight, EvidenceItem, InsightGroup, InsightPayload } from "../mocks/types";
import { Button, Drawer, Field, ProblemNotice, Tag, Textarea } from "../ui/kit";
import type { TeachingDraftKind, TeachingDraftRes } from "../../worker/api/types";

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
  const [draft, setDraft] = useState<{ group: number; kind: TeachingDraftKind; g: InsightGroup } | null>(null);
  // drafts survive switching kind or closing the drawer, so an edit isn't lost and the model isn't asked again
  const drafts = useRef(new Map<string, Drafted>());
  useEffect(() => { drafts.current.clear(); }, [assignmentId, insight?.evidenceHash]);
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
                  <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label={`Next steps for: ${g.issue}`}>
                    {(Object.keys(ACTION) as TeachingDraftKind[]).map((k) => (
                      <button key={k} type="button" className="min-h-11 rounded-md border-2 border-ink bg-white px-3 text-sm font-semibold hover:bg-bus-soft" onClick={() => setDraft({ group: i, kind: k, g })}>{ACTION[k].button}</button>
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
      <p className="mt-3 text-xs text-ink-2">Written by the model from doubts, stuck reports and feedback. It sees students only as numbers; names are added afterwards. Inferred groups are a guess from activity, not something a student said.</p>
      <Drawer open={!!draft} onClose={() => setDraft(null)} title={draft ? ACTION[draft.kind].title : ""}>
        {draft && insight && <TeachingDraft key={`${draft.group}:${draft.kind}`} cache={drafts.current} evidenceHash={insight.evidenceHash} assignmentId={assignmentId} group={draft.group} kind={draft.kind} g={draft.g} onKind={(kind) => setDraft({ ...draft, kind })} onClose={() => setDraft(null)} />}
      </Drawer>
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

// ----- teaching drafts (#81): suggestions only; the teacher edits, copies or dismisses them, and nothing is sent -----
const ACTION: Record<TeachingDraftKind, { button: string; title: string; who: string }> = {
  recap: { button: "Plan a recap", title: "Recap plan", who: "For you: a plan for the next lesson." },
  reply: { button: "Draft a reply", title: "Reply to the group", who: "A message to the students in this group, if you send it yourself." },
  practice: { button: "Suggest practice", title: "Practice questions", who: "For you to set or adapt: short questions with answers." },
};
const sentence = (x: string) => (/[.!?]$/.test(x.trim()) ? x.trim() : `${x.trim()}.`);
const demoDraft = (kind: TeachingDraftKind, g: InsightGroup): TeachingDraftRes => ({
  kind, source: "model", audience: kind === "reply" ? "group_students" : "teacher", recipients: kind === "reply" ? g.students : [], basis: g.basis,
  uncertain: g.basis === "inferred" || g.evidenceIds.length < 2, stale: false,
  ...(kind === "practice"
    ? { questions: [{ prompt: "Write two fractions equal to 1/3.", answer: "2/6 and 3/9" }, { prompt: "Is 3/6 equal to 1/2?", answer: "Yes" }] }
    : { text: kind === "recap" ? `Recap ${g.questionRef ? `${g.questionRef}: ` : ""}${sentence(g.issue)} Work one example on the board, then ask the class one quick question to check.` : `Some of you asked about ${g.questionRef ? `${g.questionRef}: ` : ""}${sentence(g.issue)} We'll go over it in the next lesson; ask again here if it's still unclear.` }),
});

type Drafted = { res: TeachingDraftRes; text: string };
function TeachingDraft({ assignmentId, evidenceHash, group, kind, g, cache, onKind, onClose }: { assignmentId: string; evidenceHash: string; group: number; kind: TeachingDraftKind; g: InsightGroup; cache: Map<string, Drafted>; onKind: (k: TeachingDraftKind) => void; onClose: () => void }) {
  const ck = `${group}:${kind}`;
  const hit = cache.get(ck);
  const [res, setRes] = useState<TeachingDraftRes | null>(hit?.res ?? null);
  const [text, setText] = useState(hit?.text ?? "");
  const [copied, setCopied] = useState("");
  const m = useMutation(async (key: string) => {
    const r = DEMO ? await mockRequest(() => demoDraft(kind, g), 500)
      : await api<TeachingDraftRes>(`/api/assignments/${encodeURIComponent(assignmentId)}/insight/draft`, { method: "POST", idemKey: key, body: { group, kind, evidenceHash } });
    const t = r.text ?? (r.questions ?? []).map((q, i) => `${i + 1}. ${q.prompt}\n   Answer: ${q.answer}`).join("\n");
    setRes(r); setText(t); cache.set(ck, { res: r, text: t });
  });
  useEffect(() => { if (!hit) void m.run(); }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once per group and kind; the parent keys this
  const copy = async () => { try { await navigator.clipboard.writeText(text); setCopied("Copied"); } catch { setCopied("Couldn't copy. Select the text and copy it."); } };
  return (
    <div className="space-y-4">
      <p className="text-sm">{ACTION[kind].who}</p>
      {m.pending && <p role="status" className="text-ink-2">Writing a draft…</p>}
      {m.error && <ProblemNotice compact problem={m.error} onRetry={() => void m.run()} />}
      {res && (
        <>
          {res.stale && <p className="rounded-md border-2 border-dashed border-ink/50 p-3 text-sm">New activity since the summary was written. The draft uses only the records still behind this group.</p>}
          {res.uncertain && <p className="rounded-md border-2 border-dashed border-ink/50 p-3 text-sm">{res.basis === "inferred" ? "This group is a guess from activity, not something students said." : "This rests on one record."} Check the records before using it.</p>}
          {res.source === "none" ? <p className="text-ink-2">No practice questions right now: they need the model, and it isn't available. Try again later, or write your own.</p> : (
            <>
              {res.source === "template" && <p className="text-sm text-ink-2">A plain starting point: the model's draft didn't pass the checks (or it's unavailable).</p>}
              <Field label="Draft (edit before you use it)"><Textarea rows={kind === "practice" ? 9 : 6} value={text} onChange={(e) => { setText(e.target.value); if (res) cache.set(ck, { res, text: e.target.value }); setCopied(""); }} /></Field>
              {res.audience === "group_students" && <p className="text-sm"><span className="text-ink-2">Would go to {res.recipients.length} student{res.recipients.length === 1 ? "" : "s"}:</span> {res.recipients.map((r) => r.name).join(", ") || "no one with a record yet"}. Nothing is sent from here.</p>}
              <div className="flex flex-wrap gap-2">
                <Button tone="bus" type="button" onClick={() => void copy()}>{copied === "Copied" ? "Copied" : "Copy the draft"}</Button>
                <Button type="button" onClick={() => { cache.delete(ck); onClose(); }}>Dismiss</Button>
              </div>
              {copied && copied !== "Copied" && <p role="status" className="text-sm text-pen">{copied}</p>}
            </>
          )}
          <p className="text-sm">Something else: {(Object.keys(ACTION) as TeachingDraftKind[]).filter((k) => k !== kind).map((k, i) => (
            <span key={k}>{i > 0 && " · "}<button type="button" className="min-h-11 underline" onClick={() => onKind(k)}>{ACTION[k].button}</button></span>
          ))}</p>
        </>
      )}
    </div>
  );
}
