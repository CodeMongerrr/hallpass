import { useState } from "react";
import { Link, useParams } from "react-router";
import { actions, useStore, write, type State } from "../lib/store";
import { remote } from "../lib/remote";
import { useMutation } from "../lib/api";

import { ago } from "../lib/tracker";
import { Button, Card, Empty, Field, Input, LinkButton, NotYet, PageHeader, ProblemNotice, StatePill, Tag, Textarea, cx, fmtDue } from "../ui/kit";

const SUBJECT_COLOR: Record<string, string> = { Maths: "bg-sky", Science: "bg-go", English: "bg-plum", Hindi: "bg-[#f08a4b]", Social: "bg-ink-2", Computer: "bg-bus" };
const myWork = (s: State) => s.workItems.filter((w) => w.studentId === (s.me?.studentId ?? s.me?.userId ?? "s_0")).map((w) => ({ w, a: s.assignments.find((a) => a.id === w.assignmentId)! }));

function WeekStrip({ items }: { items: ReturnType<typeof myWork> }) {
  const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  const days = Array.from({ length: 7 }, (_, i) => new Date(start.getTime() + i * 86_400_000));
  const today = new Date().toDateString();
  return (
    <ol className="grid grid-cols-7 gap-1 sm:gap-2" aria-label="This week">
      {days.map((d) => {
        const due = items.filter(({ a }) => new Date(a.dueAt).toDateString() === d.toDateString());
        const isToday = d.toDateString() === today;
        return (
          <li key={d.toISOString()} className={cx("min-h-24 rounded-md border-2 p-1.5 sm:p-2", isToday ? "border-ink bg-bus" : "border-rule bg-white", d.getDay() % 6 === 0 && !isToday && "bg-paper")}>
            <p className="text-center text-xs font-semibold uppercase">{d.toLocaleDateString([], { weekday: "short" })}</p>
            <p className="text-center font-display text-lg font-black">{d.getDate()}</p>
            <ul className="mt-1 flex flex-wrap justify-center gap-1 sm:block sm:space-y-1">
              {due.map(({ a, w }) => (
                <li key={w.id} title={`${a.subject}: ${a.title}`} className={cx("flex items-center gap-1 truncate text-[11px] leading-tight", (w.state === "completed" || w.state === "submitted") && "line-through opacity-60")}>
                  <span aria-hidden className={cx("size-2 shrink-0 rounded-full border border-ink", SUBJECT_COLOR[a.subject])} /><span className="hidden truncate sm:inline">{a.subject}</span>
                </li>
              ))}
            </ul>
            <span className="sr-only">{due.map(({ a }) => a.subject).join(", ") || "nothing"} due</span>
          </li>
        );
      })}
    </ol>
  );
}

function StuckForm({ workId, onDone }: { workId: string; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const m = useMutation(write((k, id: string, reason: string) => remote.moveWork(k, id, "blocked", reason), (id: string, reason: string) => actions.moveWork(id, "blocked", reason)));
  return (
    <form className="mt-3 space-y-2 rounded-md border-2 border-pen bg-pen-soft p-3" onSubmit={async (e) => { e.preventDefault(); if (await m.run(workId, reason)) onDone(); }}>
      <Field label="What are you stuck on?" hint="Your teacher sees exactly this. Reminders pause while they look."><Input required value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Q9, I don't know how to find a common denominator" /></Field>
      {m.error && <ProblemNotice compact problem={m.error} />}
      <div className="flex gap-2"><Button tone="pen" disabled={m.pending}>{m.pending ? "Sending…" : "Tell my teacher"}</Button><Button tone="ghost" type="button" onClick={onDone}>Cancel</Button></div>
    </form>
  );
}

function OnIt({ workId }: { workId: string }) {
  const m = useMutation(write((k, id: string) => remote.moveWork(k, id, "in_progress"), (id: string) => actions.moveWork(id, "in_progress")));
  return (
    <>
      <Button tone="ghost" disabled={m.pending} onClick={() => void m.run(workId)}>I'm on it</Button>
      {m.error && <div className="w-full"><ProblemNotice compact problem={m.error} /></div>}
    </>
  );
}

/** Home: what is due soon. My learning: everything, with feedback. Same cards, two places (plan section 3). */
export function StudentHome({ view = "home" }: { view?: "home" | "learning" }) {
  const s = useStore();
  const items = myWork(s).sort((x, y) => x.a.dueAt - y.a.dueAt);
  const open = items.filter(({ w }) => w.state !== "completed" && w.state !== "submitted");
  const overdue = open.filter(({ a }) => a.dueAt < Date.now());
  const [stuck, setStuck] = useState<string>();
  const fb = s.feedback.map((f) => ({ f, sub: s.submissions.find((x) => x.id === f.submissionId)! })).filter(({ sub }) => items.some(({ w }) => w.id === sub.workItemId)).sort((a, b) => b.f.at - a.f.at);
  const first = s.me?.name.split(" ")[0];

  return (
    <>
      {view === "learning" ? <PageHeader title="My learning" /> : <>
      <PageHeader kicker={s.classes.find((c) => c.id === s.students.find((x) => x.id === s.me?.studentId)?.classId)?.name} title={`Hi ${first}`} />
      <Card className={cx("mb-6 p-5", overdue.length ? "bg-pen-soft" : "bg-bus-soft")} as="div">
        <p className="text-lg font-semibold">
          {open.length === 0 ? "You're all caught up." : <>You have <strong>{open.length}</strong> thing{open.length > 1 ? "s" : ""} to do{overdue.length ? <>, <span className="text-pen">{overdue.length} past the due time</span></> : ""}. Next up: <strong>{open[0]!.a.title}</strong>, due {fmtDue(open[0]!.a.dueAt)}.</>}
        </p>
      </Card>
      <h2 className="mb-2 text-xl font-black">This week</h2>
      <WeekStrip items={items} />
      </>}
      <h2 className={cx("mb-3 text-xl font-black", view === "home" && "mt-8")}>{view === "home" ? "Due soon" : "Assignments"}</h2>
      {items.length === 0 && <Empty title="Nothing assigned yet">When a teacher sets work for your class it shows up here and in Telegram.</Empty>}
      {view === "home" && items.length > 0 && open.length === 0 && <Empty title="Nothing due right now" />}
      <ul className="grid gap-3 md:grid-cols-2">
        {(view === "home" ? open.slice(0, 3) : items).map(({ w, a }) => {
          const late = a.dueAt < Date.now() && w.state !== "completed" && w.state !== "submitted";
          const lastFb = fb.find(({ sub }) => sub.workItemId === w.id)?.f;
          return (
            <Card key={w.id} as="li" className={cx("p-4", late && "border-pen")}>
              <div className="flex items-start justify-between gap-2">
                <div><p className="text-sm text-ink-2">{a.subject}</p><h3 className="text-lg font-extrabold leading-tight">{a.title}</h3></div>
                <StatePill state={w.state} />
              </div>
              <p className={cx("mt-1 text-sm", late ? "font-semibold text-pen" : "text-ink-2")}>Due {fmtDue(a.dueAt)}</p>
              {w.state === "blocked" && <p className="mt-2 text-sm">You told your teacher: “{w.blockedReason}”. They'll get back to you.</p>}
              {w.state === "revision_requested" && lastFb && <p className="mt-2 rounded border-l-4 border-plum bg-plum-soft p-2 text-sm">{lastFb.body}</p>}
              {w.state !== "completed" && w.state !== "submitted" && (
                <div className="mt-3 flex flex-wrap gap-2">
                  <LinkButton to={`/student/submit/${w.id}`} tone="bus">{w.state === "revision_requested" ? "Hand in again" : "Hand in"}</LinkButton>
                  {w.state === "assigned" && <OnIt workId={w.id} />}
                  {w.state !== "blocked" && <Button tone="ghost" onClick={() => setStuck(w.id)}>I'm stuck</Button>}
                </div>
              )}
              {stuck === w.id && <StuckForm workId={w.id} onDone={() => setStuck(undefined)} />}
            </Card>
          );
        })}
      </ul>
      {view === "home" && open.length > 3 && <p className="mt-4"><Link to="/student/learning" className="inline-flex min-h-11 items-center font-semibold underline">All {open.length} things to do</Link></p>}
      {view === "learning" && <>
      <h2 className="mt-8 mb-3 text-xl font-black">Feedback</h2>
      {fb.length === 0 ? <Empty title="No feedback yet" /> : (
        <ol className="space-y-2">
          {fb.map(({ f, sub }) => {
            const a = items.find(({ w }) => w.id === sub.workItemId)!.a;
            return <li key={f.id} className="rounded-md border-2 border-rule bg-white p-3"><p className="flex flex-wrap items-center gap-2 text-sm"><Tag tone={f.decision === "complete" ? "go" : "pen"}>{f.decision === "complete" ? "done" : "redo"}</Tag><strong>{a.title}</strong><span className="text-ink-2">· attempt {sub.attempt} · {ago(f.at)}</span></p><p className="mt-1">{f.body}</p></li>;
          })}
        </ol>
      )}
      </>}
    </>
  );
}

type Kind = "text" | "photo" | "pdf";
export function StudentSubmit() {
  const { workId } = useParams();
  const s = useStore();
  const [kind, setKind] = useState<Kind>("photo");
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [sent, setSent] = useState(false);
  const m = useMutation(write(
    (k, id: string, sub: { kind: Kind; text?: string; file?: File | null }) => remote.submitWork(k, id, sub),
    (id: string, sub: { kind: Kind; text?: string; file?: File | null }) => actions.submitWork(id, { kind: sub.kind, text: sub.text, fileName: sub.file?.name }),
  ));
  const w = s.workItems.find((x) => x.id === workId);
  if (!w) return <Empty title="Not found" />;
  const a = s.assignments.find((x) => x.id === w.assignmentId)!;
  if (sent) return (
    <>
      <PageHeader title="Handed in" />
      <Card className="bg-go-soft p-5" as="div">
        <p className="text-lg">Got it. <strong>{a.title}</strong> is with {a.subject === "Science" ? "Ms. Rao" : "your teacher"}{file ? <>: <span className="font-mono">{file.name}</span></> : ""}.</p>
        <p className="mt-1 text-sm text-ink-2">{a.dueAt < Date.now() ? "It was after the due time, so it's marked late." : "On time."} You'll hear back in Telegram.</p>
        <LinkButton to="/student" className="mt-4">Back to my work</LinkButton>
      </Card>
    </>
  );
  return (
    <>
      <p className="mb-2"><Link to="/student" className="inline-flex items-center text-sm underline">← My work</Link></p>
      <PageHeader kicker={`${a.subject} · due ${fmtDue(a.dueAt)}`} title={a.title} />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_1.2fr]">
        <Card className="h-fit p-5" as="div"><h2 className="font-mono text-xs uppercase tracking-wider text-ink-2">What to do</h2><p className="mt-2">{a.instructions || "See the brief in your class group topic."}</p></Card>
        <Card className="p-5">
          <div role="tablist" aria-label="How to hand in" className="mb-4 grid grid-cols-3 gap-1 rounded-md border-2 border-ink p-1">
            {(["photo", "pdf", "text"] as const).map((k) => (
              <button key={k} role="tab" aria-selected={kind === k} onClick={() => { setKind(k); setFile(null); }} className={cx("rounded px-2 py-2 font-semibold", kind === k ? "bg-ink text-bus" : "hover:bg-bus-soft")}>
                {{ photo: "Photo", pdf: "File", text: "Type it" }[k]}
              </button>
            ))}
          </div>
          <form onSubmit={async (e) => { e.preventDefault(); if (await m.run(w.id, kind === "text" ? { kind, text } : { kind, file })) setSent(true); }} className="space-y-4">
            {kind === "text" ? (
              <Field label="Your answer"><Textarea required rows={8} value={text} onChange={(e) => setText(e.target.value)} /></Field>
            ) : (
              <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-md border-2 border-dashed border-ink bg-paper p-8 text-center hover:bg-bus-soft">
                <span className="font-display text-lg font-extrabold">{file ? file.name : kind === "photo" ? "Take or choose a photo" : "Choose a PDF or document"}</span>
                <span className="text-sm text-ink-2">{file ? `${Math.round(file.size / 1024)} KB · tap to change` : "Handwriting is fine. I'll read it and tell you what I understood."}</span>
                <input type="file" required className="sr-only" accept={kind === "photo" ? "image/*" : ".pdf,.doc,.docx,image/*"} {...(kind === "photo" ? { capture: "environment" as const } : {})} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
              </label>
            )}
            {m.error && <ProblemNotice compact problem={m.error} />}
            <Button tone="bus" className="w-full" disabled={m.pending || (kind === "text" ? !text.trim() : !file)}>{m.pending ? "Sending…" : m.error ? "Try again" : "Hand in"}</Button>
            <p className="text-center text-sm text-ink-2">You can also send it to @hallpass_aibot in Telegram, including as a voice note.</p>
          </form>
        </Card>
      </div>
    </>
  );
}

/** Doubts get their own record and screen with the doubts API; until then, "I'm stuck" on an assignment reaches the teacher. */
export function StudentDoubts() {
  return (
    <>
      <PageHeader title="Doubts" />
      <NotYet what="Asking and following doubts" needs="the doubts API (GET/POST /api/doubts)" />
      <p className="mt-4">For now, open an assignment in <Link to="/student/learning" className="font-semibold underline">My learning</Link> and tap "I'm stuck". Your teacher sees exactly what you write.</p>
    </>
  );
}
