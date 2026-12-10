// Reminders, for staff (#72): who would get a reminder for an assignment and why, family messages waiting for
// approval, and a preview of a run before anything is sent. Real mode only reads and writes /api/assignments/:id/reminders,
// /api/reminders/:id/approve|skip and /api/reminders/preview|run; demo mode shows what the store can say.
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { ApiProblem, DEMO, api, useMutation } from "../lib/api";
import { useStore } from "../lib/store";
import { Button, Empty, ProblemNotice, Skeleton, Tag, cx } from "../ui/kit";

type Bucket = "due" | "approval" | "quiet" | "help" | "submitted" | "failed";
type Row = { workItemId: string; studentName: string; bucket: Bucket; reason: string; nextAt: string | null; decisionId?: string; preview?: string; doubtId?: string | null };
type Audience = "student" | "guardian" | "teacher";
type Outcome = "queued" | "held_quiet" | "waiting_approval" | "no_destination";
type RunResult = { decisions: number; byOutcome: Record<Outcome, Partial<Record<Audience, number>>> };

const BUCKETS: [Bucket, string][] = [
  ["approval", "Waiting for approval"], ["failed", "Failed"], ["help", "Needs help"], ["quiet", "Quiet hours"], ["due", "Due to send"], ["submitted", "Submitted"],
];

export function AssignmentReminders({ assignmentId }: { assignmentId: string }) {
  const s = useStore();
  const [data, setData] = useState<{ rows: Row[]; error: ApiProblem | null; loaded: boolean }>({ rows: [], error: null, loaded: false });
  const load = useCallback(() => {
    if (DEMO) return;
    api<{ rows: Row[] }>(`/api/assignments/${assignmentId}/reminders`).then(
      (r) => setData({ rows: r.rows, error: null, loaded: true }),
      (e) => setData({ rows: [], error: e instanceof ApiProblem ? e : new ApiProblem("Couldn't load reminders.", 0, "internal"), loaded: true }));
  }, [assignmentId]);
  useEffect(load, [load, s.sync.at]);
  const decide = useMutation((idemKey: string, id: string, choice: "approve" | "skip") => api(`/api/reminders/${id}/${choice}`, { method: "POST", idemKey }).then(load));

  // Demo: the store knows states, not the schedule.
  const rows: Row[] = DEMO
    ? s.workItems.filter((w) => w.assignmentId === assignmentId).map((w) => ({
        workItemId: w.id, studentName: s.students.find((x) => x.id === w.studentId)?.name ?? "Student", nextAt: null,
        ...(w.state === "submitted" || w.state === "completed" ? { bucket: "submitted" as const, reason: "Handed in. No more reminders." }
          : w.state === "blocked" ? { bucket: "help" as const, reason: "Stuck and waiting for help. Reminders are paused until the doubt is answered." }
          : { bucket: "due" as const, reason: "Follows the school's reminder schedule." }),
      }))
    : data.rows;
  if (!DEMO && !data.loaded) return <Skeleton />;
  if (data.error) return <ProblemNotice problem={data.error} onRetry={load} />;
  if (!rows.length) return <Empty title="No students on this assignment yet" />;

  return (
    <div className="space-y-6">
      {decide.error && <ProblemNotice compact problem={decide.error} />}
      {BUCKETS.map(([b, label]) => {
        const list = rows.filter((r) => r.bucket === b);
        if (!list.length) return null;
        return (
          <section key={b} aria-label={label}>
            <h2 className="mb-2 flex items-center gap-2 font-display font-extrabold">{label}<span className="tabular-nums text-ink-2">{list.length}</span></h2>
            <ul className="divide-y divide-rule rounded-lg border-2 border-ink bg-white">
              {list.map((r) => (
                <li key={r.workItemId} className="p-3">
                  <p className="font-semibold">{r.studentName}</p>
                  <p className={cx("mt-0.5 text-sm", b === "failed" ? "text-pen" : "text-ink-2")}>{r.reason}</p>
                  {r.preview && <blockquote className="mt-2 rounded-md border-l-4 border-ink/30 bg-paper p-2 text-sm">{r.preview}</blockquote>}
                  {r.decisionId && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Button type="button" loading={decide.pending && decide.pendingArgs?.[0] === r.decisionId && decide.pendingArgs?.[1] === "approve"} disabled={decide.pending} onClick={() => decide.run(r.decisionId!, "approve")}>{decide.pending && decide.pendingArgs?.[0] === r.decisionId && decide.pendingArgs?.[1] === "approve" ? "Sending…" : "Approve and send"}</Button>
                      <Button type="button" tone="ghost" loading={decide.pending && decide.pendingArgs?.[0] === r.decisionId && decide.pendingArgs?.[1] === "skip"} disabled={decide.pending} onClick={() => decide.run(r.decisionId!, "skip")}>{decide.pending && decide.pendingArgs?.[0] === r.decisionId && decide.pendingArgs?.[1] === "skip" ? "Skipping…" : "Don't send"}</Button>
                      <p className="w-full text-xs text-ink-2">The message is checked again when you approve: if the student has handed in or the family has opted out, it isn't sent.</p>
                    </div>
                  )}
                  {b === "help" && <Link to={`/teacher/work/${assignmentId}/doubts`} className="mt-1 inline-block min-h-11 py-2 text-sm font-semibold underline">Open their doubt</Link>}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

const OUTCOMES: [Outcome, string][] = [["queued", "Queued to send"], ["held_quiet", "Held for quiet hours"], ["waiting_approval", "Waiting for approval"], ["no_destination", "Needs attention (no chat app linked)"]];
const sum = (r: Partial<Record<Audience, number>>) => (r.student ?? 0) + (r.guardian ?? 0) + (r.teacher ?? 0);

/** Operations: a dry run first (nothing written or sent), then Run now for the same scope. */
export function ReminderRunPanel() {
  const [preview, setPreview] = useState<RunResult | null>(null);
  const [ran, setRan] = useState<RunResult | null>(null);
  const run = useMutation((idemKey: string, dry: boolean) => DEMO ? Promise.resolve()
    : api<RunResult>(`/api/reminders/${dry ? "preview" : "run"}`, { method: "POST", idemKey }).then((r) => (dry ? (setPreview(r), setRan(null)) : (setRan(r), setPreview(null)))));
  const shown = ran ?? preview;
  return (
    <section aria-label="Reminder run" className="mt-6 max-w-xl rounded-lg border-2 border-ink bg-white p-4">
      <h2 className="font-display font-extrabold">Reminders</h2>
      <p className="mt-1 text-sm text-ink-2">Preview shows whom the next run would remind, without sending anything. Messages to families always wait for a teacher's approval.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button type="button" tone="ghost" loading={run.pending && run.pendingArgs?.[0] === true} disabled={run.pending || DEMO} onClick={() => run.run(true)}>{run.pending && run.pendingArgs?.[0] === true ? "Previewing…" : "Preview run"}</Button>
        <Button type="button" loading={run.pending && run.pendingArgs?.[0] === false} disabled={run.pending || !preview} onClick={() => run.run(false)}>{run.pending && run.pendingArgs?.[0] === false ? "Running…" : "Run now"}</Button>
      </div>
      {DEMO && <p className="mt-2 text-sm text-ink-2">Preview needs the live school server.</p>}
      {run.error && <div className="mt-3"><ProblemNotice compact problem={run.error} /></div>}
      {shown && (
        <div className="mt-3" role="status">
          <p className="text-sm font-semibold">{ran ? "Done. Delivery is confirmed in Failed deliveries above if anything doesn't go out." : `Preview: ${shown.decisions} decision${shown.decisions === 1 ? "" : "s"}, nothing sent.`}</p>
          <table className="mt-2 w-full text-left text-sm">
            <thead><tr>{["", "Students", "Families", "Teachers"].map((h) => <th key={h} scope="col" className="py-1 font-semibold">{h}</th>)}</tr></thead>
            <tbody className="divide-y divide-rule">
              {OUTCOMES.map(([o, label]) => (
                <tr key={o}>
                  <th scope="row" className="py-1 font-normal">{label}{o === "no_destination" && sum(shown.byOutcome[o]) > 0 && <> <Tag tone="pen">check</Tag></>}</th>
                  {(["student", "guardian", "teacher"] as const).map((a) => <td key={a} className="py-1 tabular-nums">{shown.byOutcome[o][a] ?? 0}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
