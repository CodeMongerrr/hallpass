// Classroom understanding (plan decision 5): what the class finds hard on one assignment, in groups of named
// students, each backed by records the teacher can open. Inferred groups say so; they are a guess, not a fact.
// shortcut: demo data until Backend's insight read API lands; real mode shows "not connected yet".
import { useState } from "react";
import { useStore, type State } from "../lib/store";
import { DEMO } from "../lib/api";
import { MISSING } from "../lib/remote";
import { ago } from "../lib/tracker";
import type { InsightGroup } from "../mocks/types";
import { Drawer, NotYet, StatePill, Tag } from "../ui/kit";
import { doubtStatus } from "./doubts";

const name = (s: State, id: string) => s.students.find((x) => x.id === id)?.name ?? "A student";

/** One source record, whatever kind it is; ids the client can't resolve are said to be missing, not hidden. */
function Evidence({ id }: { id: string }) {
  const s = useStore();
  const d = s.doubts.find((x) => x.id === id);
  if (d) {
    const first = s.doubtMessages.find((m) => m.doubtId === d.id && !m.internal);
    return (
      <>
        <p className="text-xs text-ink-2">Doubt · {name(s, d.studentId)}{d.questionRef ? ` · ${d.questionRef}` : ""} · {ago(d.createdAt)}</p>
        {first && <p className="mt-1">“{first.body}”</p>}
        <p className="mt-1"><Tag tone={doubtStatus(d).tone}>{doubtStatus(d).text}</Tag></p>
      </>
    );
  }
  const w = s.workItems.find((x) => x.id === id);
  if (w) {
    const fb = s.feedback.filter((f) => s.submissions.some((sub) => sub.id === f.submissionId && sub.workItemId === w.id)).at(-1);
    return (
      <>
        <p className="text-xs text-ink-2">Work · {name(s, w.studentId)} · last activity {ago(w.lastActivityAt)}</p>
        <p className="mt-1"><StatePill state={w.state} /></p>
        {w.blockedReason && <p className="mt-1">Said they're stuck: “{w.blockedReason}”</p>}
        {fb && <p className="mt-1">Teacher's feedback: “{fb.body}”</p>}
      </>
    );
  }
  return <p className="text-sm text-ink-2">A record this screen can't open ({id}).</p>;
}

export function UnderstandingPanel({ assignmentId }: { assignmentId: string }) {
  const s = useStore();
  const [open, setOpen] = useState<InsightGroup | null>(null);
  if (!DEMO) return <div className="mb-6"><NotYet what="What the class finds hard" needs={MISSING.insights} /></div>;
  const insight = s.insights.find((i) => i.assignmentId === assignmentId);
  if (!insight) return null; // too little evidence yet; nothing to say is better than a guess
  return (
    <section aria-labelledby="insight-h" className="mb-6 rounded-lg border-2 border-ink bg-white p-5 shadow-slip">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="insight-h" className="text-lg font-extrabold">What the class finds hard</h2>
        <p className="text-xs text-ink-2">From {insight.evidenceCount} records · updated {ago(insight.generatedAt)}</p>
      </div>
      <p className="mt-2 max-w-3xl">{insight.summary}</p>
      <ul className="mt-4 grid gap-3 md:grid-cols-2">
        {insight.groups.map((g) => (
          <li key={g.id} className={g.basis === "inferred" ? "rounded-md border-2 border-dashed border-ink/50 p-4" : "rounded-md border-2 border-ink bg-bus-soft p-4"}>
            <p className="flex flex-wrap items-center gap-2"><strong>{g.title}</strong>{g.basis === "inferred" && <Tag>inferred</Tag>}</p>
            <p className="mt-1 text-sm">{g.summary}</p>
            <p className="mt-2 text-sm"><span className="text-ink-2">{g.studentIds.length} student{g.studentIds.length === 1 ? "" : "s"}:</span> {g.studentIds.map((id) => name(s, id)).join(", ")}</p>
            <button type="button" className="mt-2 min-h-11 text-sm font-semibold underline" onClick={() => setOpen(g)}>See the {g.evidenceIds.length} record{g.evidenceIds.length === 1 ? "" : "s"} behind this</button>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-ink-2">Written by the model from doubts, stuck reports and feedback. It sees students only as numbers; names are added afterwards. Inferred groups are a guess from activity, not something a student said.</p>
      <Drawer open={!!open} onClose={() => setOpen(null)} title={open?.title ?? ""}>
        {open && (
          <>
            {open.basis === "inferred" && <p className="mb-3 rounded-md border-2 border-dashed border-ink/50 p-3 text-sm">Inferred: these students haven't said they're struggling. The group comes from what they did or didn't do.</p>}
            <ol className="space-y-3">{open.evidenceIds.map((id) => <li key={id} className="rounded-md border-2 border-ink bg-white p-3"><Evidence id={id} /></li>)}</ol>
          </>
        )}
      </Drawer>
    </section>
  );
}
