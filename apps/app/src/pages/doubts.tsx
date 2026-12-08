// Doubts (plan decision 4): one record, read by the student's Doubts page, the teacher's Inbox and the
// assignment's Doubts tab. Every change lands on that one record, so all three show the same state at once.
// shortcut: demo data only until Backend's doubts API lands; real mode shows "not connected yet".
import { useState } from "react";
import { actions, useStore, type State } from "../lib/store";
import { DEMO, mockWrite, useMutation } from "../lib/api";
import { MISSING } from "../lib/remote";
import { ago } from "../lib/tracker";
import type { Doubt } from "../mocks/types";
import { Button, Drawer, Empty, Field, Input, NotYet, PageHeader, ProblemNotice, Select, Tag, Textarea, cx } from "../ui/kit";

const fmtDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString([], { weekday: "long", day: "numeric", month: "short" });

/** What the student reads; the teacher sees the same words. */
export function doubtStatus(d: Doubt) {
  switch (d.state) {
    case "open": return { text: "Waiting for your teacher", tone: "pen" as const };
    case "acknowledged": return { text: "Your teacher has seen it", tone: "bus" as const };
    case "answered": return { text: "Answered", tone: "sky" as const };
    case "scheduled": return { text: d.scheduledFor ? `Scheduled for the next lecture on ${fmtDay(d.scheduledFor)}` : "Scheduled for the next lecture", tone: "bus" as const };
    case "resolved": return { text: "Resolved", tone: "go" as const };
  }
}

const who = (s: State, id: string) => s.students.find((x) => x.id === id)?.name ?? s.teachers.find((x) => x.id === id)?.name ?? (s.me?.userId === id ? "You" : "Someone");
const nextSchoolDay = () => { const d = new Date(); do d.setDate(d.getDate() + 1); while (d.getDay() === 0); return d.toLocaleDateString("en-CA"); };

/** The conversation and the actions the viewer may take. Students never see internal notes. */
function Thread({ doubt }: { doubt: Doubt }) {
  const s = useStore();
  const staff = s.me?.role === "teacher" || s.me?.role === "admin";
  const [body, setBody] = useState("");
  const [internal, setInternal] = useState(false);
  const [when, setWhen] = useState(nextSchoolDay);
  const reply = useMutation(mockWrite("POST /api/doubts/:id/messages", actions.replyDoubt));
  const move = useMutation(mockWrite("POST /api/doubts/:id/state", actions.setDoubtState));
  const msgs = s.doubtMessages.filter((m) => m.doubtId === doubt.id && (staff || !m.internal)).sort((a, b) => a.createdAt - b.createdAt);
  const a = s.assignments.find((x) => x.id === doubt.assignmentId);
  const st = doubtStatus(doubt);
  return (
    <div className="space-y-4">
      <p className="text-sm text-ink-2">{a ? `${a.subject}: ${a.title}` : "General"}{doubt.questionRef ? ` · ${doubt.questionRef}` : ""}</p>
      <p><Tag tone={st.tone}>{st.text}</Tag></p>
      <ol className="space-y-2">
        {msgs.map((m) => (
          <li key={m.id} className={cx("rounded-lg border-2 p-3", m.internal ? "border-dashed border-ink/40 bg-paper" : m.authorId === doubt.studentId ? "border-ink bg-white" : "border-ink bg-bus-soft")}>
            <p className="text-xs text-ink-2">{who(s, m.authorId)} · {ago(m.createdAt)}{m.internal && " · note for staff only"}</p>
            <p className="mt-1 whitespace-pre-wrap">{m.body}</p>
          </li>
        ))}
      </ol>
      {doubt.state !== "resolved" && (
        <form className="space-y-2" onSubmit={async (e) => { e.preventDefault(); if (await reply.run(doubt.id, body.trim(), internal)) { setBody(""); setInternal(false); } }}>
          <Field label={staff ? "Reply" : "Add to your doubt"}><Textarea rows={3} required value={body} onChange={(e) => setBody(e.target.value)} /></Field>
          {staff && <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="size-5 accent-ink" checked={internal} onChange={(e) => setInternal(e.target.checked)} />Note for staff only (the student won't see it)</label>}
          {reply.error && <ProblemNotice compact problem={reply.error} />}
          <Button disabled={!body.trim() || reply.pending}>{reply.pending ? "Sending…" : internal ? "Save note" : "Send"}</Button>
        </form>
      )}
      <div className="flex flex-wrap gap-2 border-t-2 border-rule pt-4">
        {staff && doubt.state === "open" && <Button tone="ghost" disabled={move.pending} onClick={() => void move.run(doubt.id, "acknowledged")}>Mark as seen</Button>}
        {staff && doubt.state !== "resolved" && (
          <span className="flex flex-wrap items-end gap-2">
            <Field label="Next lecture"><Input type="date" value={when} min={new Date().toLocaleDateString("en-CA")} onChange={(e) => setWhen(e.target.value)} /></Field>
            <Button tone="ghost" disabled={move.pending} onClick={() => void move.run(doubt.id, "scheduled", when)}>Take it in class</Button>
          </span>
        )}
        {doubt.state !== "resolved" && <Button tone="go" disabled={move.pending} onClick={() => void move.run(doubt.id, "resolved")}>{staff ? "Resolve" : "My doubt is cleared"}</Button>}
        {doubt.state === "resolved" && <Button tone="ghost" disabled={move.pending} onClick={() => void move.run(doubt.id, "open")}>Reopen</Button>}
      </div>
      {move.error && <ProblemNotice compact problem={move.error} />}
    </div>
  );
}

/** A list of doubts with a thread drawer; shared by the teacher's Inbox and an assignment's Doubts tab. */
export function DoubtList({ doubts, empty }: { doubts: Doubt[]; empty: string }) {
  const s = useStore();
  const [openId, setOpenId] = useState<string | null>(null);
  const [filter, setFilter] = useState<"active" | "all">("active");
  const shown = doubts.filter((d) => filter === "all" || d.state !== "resolved").sort((a, b) => b.updatedAt - a.updatedAt);
  const sel = s.doubts.find((d) => d.id === openId);
  return (
    <>
      <div role="group" aria-label="Show" className="mb-3 flex gap-1">
        {(["active", "all"] as const).map((f) => <Button key={f} tone={filter === f ? "ink" : "ghost"} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f === "active" ? "Needs attention" : "All"}</Button>)}
      </div>
      {shown.length === 0 ? <Empty title={empty} /> : (
        <ul className="space-y-2">
          {shown.map((d) => {
            const st = doubtStatus(d), last = s.doubtMessages.filter((m) => m.doubtId === d.id && !m.internal).at(-1), a = s.assignments.find((x) => x.id === d.assignmentId);
            return (
              <li key={d.id}>
                <button type="button" onClick={() => setOpenId(d.id)} className={cx("block w-full rounded-lg border-2 border-ink bg-white p-4 text-left shadow-slip-sm hover:bg-bus-soft", d.state === "open" && "border-pen")}>
                  <span className="flex flex-wrap items-baseline justify-between gap-2"><span className="font-semibold">{who(s, d.studentId)}</span><span className="text-xs text-ink-2">{ago(d.updatedAt)}</span></span>
                  <span className="block text-sm text-ink-2">{a ? `${a.subject}: ${a.title}` : "General"}{d.questionRef ? ` · ${d.questionRef}` : ""}</span>
                  {last && <span className="mt-1 line-clamp-2 block">{last.body}</span>}
                  <span className="mt-2 block"><Tag tone={st.tone}>{st.text}</Tag></span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <Drawer open={!!sel} onClose={() => setOpenId(null)} title={sel ? `${who(s, sel.studentId)}'s doubt` : ""}>{sel && <Thread doubt={sel} />}</Drawer>
    </>
  );
}

/** Student: raise a doubt and follow it. */
export function StudentDoubtsPage() {
  const s = useStore();
  const [openId, setOpenId] = useState<string | null>(null);
  const [assignmentId, setAssignmentId] = useState(() => new URLSearchParams(location.search).get("assignment") ?? "");
  const [ref, setRef] = useState("");
  const [body, setBody] = useState("");
  const [sent, setSent] = useState("");
  const m = useMutation(mockWrite("POST /api/doubts", actions.raiseDoubt));
  if (!DEMO) return <><PageHeader title="Doubts" /><NotYet what="Asking and following doubts" needs={MISSING.doubts} /></>;
  const me = s.me?.studentId ?? s.me?.userId ?? "";
  const student = s.students.find((x) => x.id === me);
  const mine = s.doubts.filter((d) => d.studentId === me).sort((a, b) => b.updatedAt - a.updatedAt);
  const work = s.workItems.filter((w) => w.studentId === me).map((w) => s.assignments.find((a) => a.id === w.assignmentId)!).filter(Boolean);
  const sel = mine.find((d) => d.id === openId);
  return (
    <>
      <PageHeader title="Doubts" />
      <form className="mb-8 space-y-3 rounded-lg border-2 border-ink bg-white p-5 shadow-slip" onSubmit={async (e) => {
        e.preventDefault();
        if (await m.run({ classId: student?.classId ?? "", studentId: me, assignmentId: assignmentId || undefined, questionRef: ref.trim() || undefined }, body.trim())) {
          setSent("Sent to your teacher. You'll see their answer here and in Telegram."); setBody(""); setRef("");
        }
      }}>
        <h2 className="text-lg font-extrabold">Ask a doubt</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="About"><Select value={assignmentId} onChange={(e) => setAssignmentId(e.target.value)}><option value="">Something general</option>{work.map((a) => <option key={a.id} value={a.id}>{a.subject}: {a.title}</option>)}</Select></Field>
          <Field label="Which question or part (optional)"><Input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="Q9" maxLength={60} /></Field>
        </div>
        <Field label="Your doubt" hint="Say what you tried. A voice note in Telegram works too."><Textarea rows={3} required value={body} onChange={(e) => { setBody(e.target.value); setSent(""); }} /></Field>
        {m.error && <ProblemNotice compact problem={m.error} />}
        <div className="flex flex-wrap items-center gap-3">
          <Button tone="bus" disabled={!body.trim() || m.pending}>{m.pending ? "Sending…" : "Send to my teacher"}</Button>
          <p role="status" className="text-sm font-semibold text-go">{sent}</p>
        </div>
      </form>
      <h2 className="mb-3 text-xl font-black">My doubts</h2>
      {mine.length === 0 ? <Empty title="No doubts yet">When you ask one, you can follow it here.</Empty> : (
        <ul className="space-y-2">
          {mine.map((d) => {
            const st = doubtStatus(d), a = s.assignments.find((x) => x.id === d.assignmentId);
            return (
              <li key={d.id}>
                <button type="button" onClick={() => setOpenId(d.id)} className="block w-full rounded-lg border-2 border-ink bg-white p-4 text-left shadow-slip-sm hover:bg-bus-soft">
                  <span className="block font-semibold">{a ? `${a.subject}: ${a.title}` : "General"}{d.questionRef ? ` · ${d.questionRef}` : ""}</span>
                  <span className="mt-1 block"><Tag tone={st.tone}>{st.text}</Tag> <span className="text-xs text-ink-2">{ago(d.updatedAt)}</span></span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <Drawer open={!!sel} onClose={() => setOpenId(null)} title="Your doubt">{sel && <Thread doubt={sel} />}</Drawer>
    </>
  );
}

