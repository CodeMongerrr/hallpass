import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { actions, useStore, write, type State } from "../lib/store";
import { remote } from "../lib/remote";
import { ClassNotes } from "./lessons";
import { DEMO, api, useMutation } from "../lib/api";
import type { DayChange, DayChanges, TranscribeRes } from "../../worker/api/types";
import type { Feedback, Submission } from "../mocks/types";
import { useAttempts } from "../lib/submissions";

import { ago, dayAround, minuteOf, schoolDate, schoolMinute, toMin } from "../lib/tracker";
import { todayWeekday, useSchedule } from "./student-schedule";
import { doubtStatus } from "./doubts";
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
      <div className="flex gap-2"><Button tone="pen" loading={m.pending}>{m.pending ? "Sending…" : "Tell my teacher"}</Button><Button tone="ghost" type="button" disabled={m.pending} onClick={onDone}>Cancel</Button></div>
    </form>
  );
}

function OnIt({ workId }: { workId: string }) {
  const m = useMutation(write((k, id: string) => remote.moveWork(k, id, "in_progress"), (id: string) => actions.moveWork(id, "in_progress")));
  return (
    <>
      <Button tone="ghost" loading={m.pending} onClick={() => void m.run(workId)}>{m.pending ? "Saving…" : "I'm on it"}</Button>
      {m.error && <div className="w-full"><ProblemNotice compact problem={m.error} /></div>}
    </>
  );
}

/** Home's first card: what's on now and next, who teaches it and where, and where to ask for help. */
/** Cover and room changes for today, from GET /api/me/day (the student's own class only). */
function useDayChanges(date: string) {
  const [changes, setChanges] = useState<DayChange[]>([]);
  useEffect(() => {
    if (DEMO || !date) return;
    let live = true;
    api<DayChanges>(`/api/me/day?date=${date}`).then((d) => live && setChanges(d.changes), () => {}); // no changes shown beats a broken card
    return () => { live = false; };
  }, [date]);
  return changes;
}

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** Home's first card: one period at a time (now by default), who teaches it and where, what changed, and its details. */
function StudentDay({ items }: { items: ReturnType<typeof myWork> }) {
  const s = useStore();
  const [params, setParams] = useSearchParams();
  const { periods, error, retry, savedAt } = useSchedule();
  const minute = DEMO ? minuteOf(Date.now()) : schoolMinute(s.school.timezone);
  const today = useMemo(() => (periods?.filter((p) => p.weekday === todayWeekday(s.school.timezone)) ?? []).sort((a, b) => a.start.localeCompare(b.start)), [periods, s.school.timezone]);
  const changes = useDayChanges(DEMO ? "" : schoolDate(s.school.timezone));
  const { now, next, done } = dayAround(today, minute);
  const home = today.indexOf(now ?? next ?? today[today.length - 1]!);
  const asked = today.findIndex((p) => p.id === params.get("p"));
  const idx = asked >= 0 ? asked : home;
  // The chosen period stays in the address, so Back from a hand-in returns to it.
  const pick = (i: number) => setParams((q) => { const n = new URLSearchParams(q); if (i === home) n.delete("p"); else n.set("p", today[i]!.id); return n; }, { replace: true });
  const p = today[idx];
  const change = p && changes.find((c) => c.slotId === p.id);
  const open = (subject: string | null) => items.filter(({ a, w }) => a.subject === subject && w.state !== "completed" && w.state !== "submitted");
  const notes = (subject: string | null) => s.classNotes.filter((n) => n.subject === subject).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 2);
  const tag = !p ? "" : p === now ? "Now" : p === next ? "Next" : toMin(p.end) <= minute ? "Earlier" : "Later";

  let body;
  if (!periods && error) body = <><p className="font-semibold">Couldn't load your timetable.</p><p className="text-sm text-ink-2">Your work below is still up to date.</p><Button tone="ghost" className="mt-2" onClick={retry}>Try again</Button></>;
  else if (!periods) body = <p aria-busy="true" className="text-ink-2">Loading your day…</p>;
  else if (!periods.length) body = <p className="font-semibold">Your timetable isn't published yet. Your school adds it.</p>;
  else if (!today.length) body = <p className="font-semibold">No classes today.</p>;
  else body = (
    <>
      {!now && <p className="mb-2 text-sm font-semibold text-ink-2">{done ? "No more classes today." : next ? `Free until ${next.start}.` : ""}</p>}
      {p && (
        <div>
          <p className="font-mono text-xs uppercase tracking-wider text-ink-2">{tag} · {p.start}–{p.end}</p>
          <p className="text-2xl font-black">{p.subject ?? "Class"}</p>
          <p className="text-sm">
            {change?.kind === "covered" && change.otherTeacher ? <><strong>{change.otherTeacher}</strong> is covering</> : p.teacher.name}
            {" · "}{change?.roomName && change.roomName !== p.roomName ? <><strong>{change.roomName}</strong> <span className="text-ink-2">(moved from {p.roomName ?? "the usual room"})</span></> : p.roomName ?? "Room not set"}
          </p>
          {change && (
            <p role="status" className="mt-2 rounded-md bg-bus-soft p-2 text-sm">
              {change.kind === "room" ? "Room changed" : change.kind === "covered" ? "Cover teacher today" : "Your teacher is away; cover is being arranged"}
              {change.publishedAt ? ` · updated at ${fmtTime(change.publishedAt)}` : ""}
            </p>
          )}
          <details className="mt-3 rounded-md border-2 border-rule">
            <summary className="flex min-h-11 cursor-pointer items-center px-3 font-semibold">Lesson, notes and work</summary>
            <div className="space-y-3 px-3 pb-3 text-sm">
              <div>
                <p className="font-semibold">Notes</p>
                {notes(p.subject).length === 0 ? <p className="text-ink-2">No notes shared for {p.subject ?? "this subject"} yet.</p>
                  : <ul>{notes(p.subject).map((n) => <li key={n.lessonId}><a className="underline" href={`/api/files/${encodeURIComponent(n.fileKey)}`}>{n.topic ?? "Class notes"}</a> <span className="text-ink-2">· {n.date}</span></li>)}</ul>}
              </div>
              <div>
                <p className="font-semibold">Work to do</p>
                {open(p.subject).length === 0 ? <p className="text-ink-2">Nothing open in {p.subject ?? "this subject"}.</p>
                  : <ul>{open(p.subject).map(({ w, a }) => <li key={w.id}><Link className="underline" to={`/student/submit/${w.id}`}>{a.title}</Link> <span className="text-ink-2">· due {fmtDue(a.dueAt)}</span></li>)}</ul>}
              </div>
              <LinkButton to={open(p.subject)[0] ? `/student/doubts?assignment=${open(p.subject)[0]!.a.id}` : "/student/doubts"} tone="ghost">Ask for help</LinkButton>
            </div>
          </details>
          <div role="group" aria-label="Move between periods" className="mt-3 flex flex-wrap items-center gap-1">
            {([[-2, "Back two periods"], [-1, "Back one period"], [1, "Forward one period"], [2, "Forward two periods"]] as const).map(([step, label]) => {
              const to = idx + step, ok = to >= 0 && to < today.length;
              return <Button key={step} tone="ghost" className="min-w-11 px-3 shadow-none" aria-label={label} title={ok ? label : `${label}: none left today`} disabled={!ok} onClick={() => pick(to)}>
                {step < 0 ? "‹".repeat(-step) : "›".repeat(step)}
              </Button>;
            })}
            {idx !== home && <Button tone="bus" onClick={() => pick(home)}>Back to now</Button>}
          </div>
        </div>
      )}
      {savedAt && <p className="mt-3 text-sm text-ink-2">Couldn't refresh. This is your timetable as of {new Date(savedAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}. <button type="button" className="min-h-11 underline" onClick={retry}>Try again</button></p>}
    </>
  );
  return (
    <Card className="mb-6 p-5" as="section" aria-labelledby="my-day">
      <div className="mb-3 flex items-center justify-between gap-2"><h2 id="my-day" className="text-lg font-extrabold">Today</h2><Link to="/student/learning/schedule" className="inline-flex min-h-11 items-center text-sm font-semibold underline">Whole timetable</Link></div>
      {body}
    </Card>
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
  const meStudent = s.me?.studentId ?? s.me?.userId;
  const helping = s.doubts.filter((d) => d.studentId === meStudent && d.state !== "resolved").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  return (
    <>
      {view === "learning" ? <PageHeader title="My learning"><LinkButton to="/student/learning/schedule" tone="ghost">Timetable</LinkButton></PageHeader> : <>
      <PageHeader title={`Hi ${first}`} />
      <StudentDay items={items} />
      <Card className={cx("mb-6 p-5", overdue.length ? "bg-pen-soft" : "bg-bus-soft")} as="div">
        <p className="text-lg font-semibold">
          {open.length === 0 ? "You're all caught up." : <>You have <strong>{open.length}</strong> thing{open.length > 1 ? "s" : ""} to do{overdue.length ? <>, <span className="text-pen">{overdue.length} past the due time</span></> : ""}. Next up: <strong>{open[0]!.a.title}</strong>, due {fmtDue(open[0]!.a.dueAt)}.</>}
        </p>
      </Card>
      {helping.length > 0 && (
        <section aria-labelledby="my-questions" className="mb-6">
          <h2 id="my-questions" className="mb-2 text-xl font-black">Your questions</h2>
          <ul className="space-y-2">
            {helping.slice(0, 3).map((d) => (
              <li key={d.id}><Link to="/student/doubts" className="flex min-h-11 flex-wrap items-center justify-between gap-2 rounded-lg border-2 border-ink bg-white p-3 hover:bg-bus-soft">
                <span className="font-semibold">{d.assignmentTitle ?? "General question"}{d.questionRef ? ` · ${d.questionRef}` : ""}</span><Tag tone={doubtStatus(d).tone}>{doubtStatus(d).text}</Tag>
              </Link></li>
            ))}
          </ul>
        </section>
      )}
      <h2 className="mb-2 text-xl font-black">This week</h2>
      <WeekStrip items={items} />
      </>}
      <h2 className={cx("mb-3 text-xl font-black", view === "home" && "mt-8")}>{view === "home" ? "Due next" : "Assignments"}</h2>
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
                  <LinkButton to={`/student/doubts?assignment=${a.id}`} tone="ghost">Ask a doubt</LinkButton>
                </div>
              )}
              {stuck === w.id && <StuckForm workId={w.id} onDone={() => setStuck(undefined)} />}
            </Card>
          );
        })}
      </ul>
      {view === "home" && open.length > 3 && <p className="mt-4"><Link to="/student/learning" className="inline-flex min-h-11 items-center font-semibold underline">All {open.length} things to do</Link></p>}
      {view === "learning" && <>
      <h2 className="mt-8 mb-3 text-xl font-black">Class notes</h2>
      <ClassNotes />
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

type Kind = "photo" | "pdf" | "voice" | "text";
const MAX_MB = 20;
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 1024 * 1024 ? 2 : 1)} MB`;

/** Record a voice note; the words come back to edit, and the recording itself is handed in too. */
function VoiceHandIn({ onDone }: { onDone: (file: File, transcript: string | null) => void }) {
  const [state, setState] = useState<"idle" | "recording" | "working">("idle");
  const [note, setNote] = useState("");
  const rec = useRef<MediaRecorder | null>(null);
  if (typeof MediaRecorder === "undefined") return <p className="text-sm text-ink-2">This browser can't record. Send a voice note to @hallpass_aibot in Telegram instead.</p>;
  const start = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks: Blob[] = [], r = new MediaRecorder(stream);
      r.ondataavailable = (e) => chunks.push(e.data);
      r.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        setState("working");
        const type = r.mimeType || "audio/webm";
        const file = new File(chunks, `voice-note.${type.includes("mp4") ? "m4a" : "webm"}`, { type });
        let words: string | null = null;
        try {
          const form = new FormData(); form.append("file", file);
          words = DEMO ? "In the poster I showed the sun, then grass, then a rabbit and a fox." : (await api<TranscribeRes>("/api/doubts/transcribe", { method: "POST", body: form })).text || null;
        } catch { setNote("I couldn't write down what you said, but your recording will still be handed in."); }
        onDone(file, words); setState("idle");
      };
      rec.current = r; r.start(); setState("recording"); setNote("");
    } catch { setNote("Hallpass can't use the microphone here. Choose a file or type it instead."); }
  };
  return (
    <div className="space-y-2 rounded-md border-2 border-dashed border-ink bg-paper p-6 text-center">
      {state === "recording" ? <Button type="button" tone="pen" onClick={() => rec.current?.stop()}>Stop recording</Button>
        : <Button type="button" tone="ghost" disabled={state === "working"} onClick={() => void start()}>{state === "working" ? "Writing it down…" : "Record a voice note"}</Button>}
      <p role="status" className="text-sm text-ink-2">{state === "recording" ? "Recording… say your answer." : note}</p>
    </div>
  );
}

/** What each attempt is now, in the words the student and teacher both see. */
function attemptStatus(sub: Submission, fb: Feedback | undefined, latest: boolean) {
  if (fb?.decision === "revision") return { text: "Revision requested", tone: "pen" as const };
  if (fb?.decision === "complete") return { text: "Done", tone: "go" as const };
  return latest ? { text: "Awaiting feedback", tone: "bus" as const } : { text: "Received", tone: "plain" as const };
}

export function StudentSubmit() {
  const { workId = "" } = useParams();
  const [params] = useSearchParams();
  const s = useStore();
  const [kind, setKind] = useState<Kind>("photo");
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [receipt, setReceipt] = useState<{ attempt: number; at: number } | null>(null);
  useEffect(() => { if (!file) return setPreview(null); const u = URL.createObjectURL(file); setPreview(u); return () => URL.revokeObjectURL(u); }, [file]);
  const m = useMutation(write(
    (k, id: string, sub: { kind: Kind; text?: string; file?: File | null }) => remote.submitWork(k, id, sub, (sent, total) => setProgress(sent / total)),
    (id: string, sub: { kind: Kind; text?: string; file?: File | null }) => actions.submitWork(id, { kind: sub.kind, text: sub.text, fileName: sub.file?.name }),
  ));
  const real = useAttempts(workId, s.sync.at);
  const w = s.workItems.find((x) => x.id === workId);
  if (!w) return <Empty title="Not found">This work isn't yours, or it has been removed.</Empty>;
  const a = s.assignments.find((x) => x.id === w.assignmentId)!;
  const subs = (DEMO ? s.submissions.filter((x) => x.workItemId === w.id) : real.subs ?? []).slice().sort((x, y) => y.attempt - x.attempt);
  const fbs = DEMO ? s.feedback : real.feedback;
  const fbFor = (id: string) => fbs.filter((f) => f.submissionId === id).sort((x, y) => y.at - x.at)[0];
  const done = w.state === "completed";
  const lastFb = subs[0] && fbFor(subs[0].id);
  const tooBig = !!file && file.size > MAX_MB * 1024 * 1024;
  const ready = kind === "text" ? !!text.trim() : !!file && !tooBig;
  const send = async () => {
    setProgress(file ? 0 : null);
    const ok = await m.run(w.id, kind === "text" ? { kind, text } : { kind, file, text: kind === "voice" && text.trim() ? text.trim() : undefined });
    setProgress(null);
    if (ok) { setReceipt({ attempt: (subs[0]?.attempt ?? 0) + 1, at: Date.now() }); setFile(null); setText(""); }
  };
  const focus = Number(params.get("attempt")) || null;

  return (
    <>
      <p className="mb-2"><Link to="/student" className="inline-flex min-h-11 items-center text-sm underline">← My work</Link></p>
      <PageHeader kicker={`${a.subject} · due ${fmtDue(a.dueAt)}`} title={a.title}><StatePill state={w.state} /></PageHeader>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_1.2fr]">
        <div className="space-y-4">
          <Card className="h-fit p-5" as="div"><h2 className="font-mono text-xs uppercase tracking-wider text-ink-2">What to do</h2><p className="mt-2 whitespace-pre-wrap">{a.instructions || "See the brief in your class group topic."}</p></Card>
          {w.state === "revision_requested" && lastFb && (
            <Card className="border-plum bg-plum-soft p-5" as="div">
              <h2 className="font-extrabold">What to fix</h2>
              <p className="mt-1 whitespace-pre-wrap">{lastFb.body}</p>
              <p className="mt-2 text-sm">Next: fix it and hand in again below. It becomes attempt {(subs[0]?.attempt ?? 0) + 1}.</p>
            </Card>
          )}
        </div>
        <div className="space-y-4">
          {receipt && (
            <Card className="bg-go-soft p-5" as="div">
              <p role="status" className="text-lg font-semibold">Received: attempt {receipt.attempt}, at {new Date(receipt.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.</p>
              <p className="mt-1 text-sm">{receipt.at > a.dueAt ? "It was after the due time, so it's marked late." : "On time."} Awaiting feedback; you'll hear back here and in Telegram.</p>
            </Card>
          )}
          {done ? <Card className="p-5" as="div"><p className="font-semibold">Your teacher marked this done. Nothing more to hand in.</p></Card> : (
            <Card className="p-5">
              <h2 className="mb-3 text-lg font-extrabold">{subs.length ? "Hand in again" : "Hand in work"}</h2>
              <div role="tablist" aria-label="How to hand in" className="mb-4 grid grid-cols-4 gap-1 rounded-md border-2 border-ink p-1">
                {(["photo", "pdf", "voice", "text"] as const).map((k) => (
                  <button key={k} type="button" role="tab" aria-selected={kind === k} onClick={() => { setKind(k); setFile(null); setText(""); }} className={cx("min-h-11 rounded px-1 text-sm font-semibold", kind === k ? "bg-ink text-bus" : "hover:bg-bus-soft")}>
                    {{ photo: "Photo", pdf: "File", voice: "Voice", text: "Type it" }[k]}
                  </button>
                ))}
              </div>
              <form onSubmit={(e) => { e.preventDefault(); void send(); }} className="space-y-4">
                {kind === "text" && <Field label="Your answer"><Textarea required rows={8} value={text} onChange={(e) => setText(e.target.value)} /></Field>}
                {(kind === "photo" || kind === "pdf") && (
                  <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-md border-2 border-dashed border-ink bg-paper p-8 text-center hover:bg-bus-soft">
                    <span className="font-display text-lg font-extrabold">{file ? file.name : kind === "photo" ? "Take or choose a photo" : "Choose a PDF or document"}</span>
                    <span className="text-sm text-ink-2">{file ? `${mb(file.size)} · tap to change` : `Up to ${MAX_MB} MB. Handwriting is fine.`}</span>
                    <input type="file" className="sr-only" accept={kind === "photo" ? "image/*" : ".pdf,.docx,image/*"} {...(kind === "photo" ? { capture: "environment" as const } : {})} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
                  </label>
                )}
                {kind === "voice" && !file && <VoiceHandIn onDone={(f, words) => { setFile(f); setText(words ?? ""); }} />}
                {tooBig && <p role="alert" className="text-sm font-semibold text-pen">That file is {mb(file!.size)}; the limit is {MAX_MB} MB. Take a smaller photo or split the PDF.</p>}
                {file && !tooBig && preview && (
                  <div className="rounded-md border-2 border-rule p-3">
                    <p className="mb-2 text-sm font-semibold">Check before you hand in</p>
                    {file.type.startsWith("image/") ? <img src={preview} alt="Your photo" className="max-h-72 rounded border border-rule" />
                      : file.type.startsWith("audio/") ? <audio controls src={preview} className="w-full" />
                      : <a className="underline" href={preview} target="_blank" rel="noreferrer">Open {file.name} to check it</a>}
                    {kind === "voice" && <div className="mt-3"><Field label="What you said" hint="Fix any words I got wrong. Your teacher gets this and the recording."><Textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} /></Field>
                      <button type="button" className="min-h-11 text-sm underline" onClick={() => { setFile(null); setText(""); }}>Record again</button></div>}
                  </div>
                )}
                {progress !== null && m.pending && (
                  <div role="status"><p className="text-sm">Uploading {file ? mb(file.size) : ""}… {Math.round(progress * 100)}%</p>
                    <div className="mt-1 h-2 w-full overflow-hidden rounded bg-rule"><div className="h-full bg-ink" style={{ width: `${Math.round(progress * 100)}%` }} /></div></div>
                )}
                {m.error && <ProblemNotice compact problem={{ ...m.error, title: `${m.error.title} Nothing was lost; try again and it stays one attempt.` }} />}
                <Button tone="bus" className="w-full" loading={m.pending} disabled={!ready}>{m.pending ? "Sending…" : m.error ? "Try again" : `Hand in as attempt ${(subs[0]?.attempt ?? 0) + 1}`}</Button>
                <p className="text-center text-sm text-ink-2">You can also send it to @hallpass_aibot in Telegram.</p>
              </form>
            </Card>
          )}
          {subs.length > 0 && (
            <section aria-labelledby="attempts">
              <h2 id="attempts" className="mb-2 text-lg font-extrabold">Your attempts</h2>
              <ol className="space-y-2">
                {subs.map((sub, i) => {
                  const fb = fbFor(sub.id), st = attemptStatus(sub, fb, i === 0);
                  return (
                    <li key={sub.id} id={`attempt-${sub.attempt}`} className={cx("rounded-md border-2 bg-white p-3", focus === sub.attempt ? "border-ink" : "border-rule")}>
                      <p className="flex flex-wrap items-center gap-2 text-sm"><strong>Attempt {sub.attempt}</strong><span className="text-ink-2">{new Date(sub.at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })} · {sub.kind}</span><Tag tone={st.tone}>{st.text}</Tag></p>
                      {sub.fileKey && <a className="text-sm underline" href={`/api/files/${encodeURIComponent(sub.fileKey)}`}>Open what you sent</a>}
                      {sub.text && <p className="mt-1 line-clamp-3 text-sm">{sub.text}</p>}
                      {fb && <p className="mt-2 rounded border-l-4 border-plum bg-plum-soft p-2 text-sm">{fb.body}</p>}
                    </li>
                  );
                })}
              </ol>
            </section>
          )}
        </div>
      </div>
    </>
  );
}
