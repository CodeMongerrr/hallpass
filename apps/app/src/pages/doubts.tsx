// Doubts (plan decision 4): one record, read by the student's Doubts page, the teacher's Inbox and the
// assignment's Doubts tab. Every change lands on that one record, so all three show the same state at once.
// Real mode uses Backend's doubts API (be/doubts); demo mode the seeded school.
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { BUCKETS, triage, type Bucket } from "../lib/triage";
import { actions, isStaff, useStore, write, type State } from "../lib/store";
import { ApiProblem, DEMO, api, mockRequest, useMutation } from "../lib/api";
import type { SimilarDoubt, TranscribeRes } from "../../worker/api/types";
import { remote } from "../lib/remote";
import { ago } from "../lib/tracker";
import type { Doubt, DoubtMessage } from "../mocks/types";
import { Button, Drawer, Empty, Field, Input, PageHeader, ProblemNotice, Select, Tag, Textarea, cx } from "../ui/kit";

const weekdayOf = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString([], { weekday: "long", timeZone: "UTC" });

/** What the student reads; the teacher sees the same words. */
export function doubtStatus(d: Doubt) {
  switch (d.state) {
    case "open": return { text: "Waiting for your teacher", tone: "pen" as const };
    case "acknowledged": return { text: "Your teacher has seen it", tone: "bus" as const };
    case "answered": return { text: "Your teacher replied", tone: "sky" as const };
    case "scheduled": return { text: d.scheduledFor ? `Planned for ${weekdayOf(d.scheduledFor)}'s lesson` : "Planned for the next lesson", tone: "bus" as const };
    case "resolved": return { text: "Resolved", tone: "go" as const };
  }
}

const who = (s: State, id: string, d?: Doubt) => (d && id === d.studentId ? d.studentName : undefined) ?? s.students.find((x) => x.id === id)?.name ?? s.teachers.find((x) => x.id === id)?.name ?? (s.me?.userId === id ? "You" : "Someone");
const ms = (iso: string) => Date.parse(iso);
/** Messages carry the author's user id, not the student record id, so name them by role. */
const author = (s: State, m: DoubtMessage, d: Doubt) =>
  m.authorId === s.me?.userId ? "You" : m.authorRole === "student" ? d.studentName : s.teachers.find((t) => t.id === m.authorId)?.name ?? "Teacher";
const nextSchoolDay = () => { const d = new Date(); do d.setDate(d.getDate() + 1); while (d.getDay() === 0); return d.toLocaleDateString("en-CA"); };

/** The conversation and the actions the viewer may take. Students never see internal notes. */
/** In real mode, the doubt with its messages, refetched whenever the school reloads (live doubt.changed). */
function useMessages(doubt: Doubt, staff: boolean) {
  const s = useStore();
  const [real, setReal] = useState<{ msgs: DoubtMessage[] | null; error: ApiProblem | null }>({ msgs: null, error: null });
  useEffect(() => {
    if (DEMO) return;
    let live = true;
    remote.doubt(doubt.id).then((d) => live && setReal({ msgs: d.messages, error: null }), (e) => live && setReal({ msgs: null, error: e instanceof ApiProblem ? e : new ApiProblem("Couldn't load this doubt.", 0, "internal") }));
    return () => { live = false; };
  }, [doubt.id, doubt.updatedAt, s.sync.at]);
  const demo = s.doubtMessages.filter((m) => m.doubtId === doubt.id && (staff || !m.internal));
  return DEMO ? { msgs: demo, error: null } : real;
}

/** Teacher only: earlier questions in this class that read alike, each one a link to its own thread. */
function Similar({ doubt, onOpen }: { doubt: Doubt; onOpen?: (id: string) => void }) {
  const s = useStore();
  const [list, setList] = useState<SimilarDoubt[] | null>(null);
  useEffect(() => {
    if (DEMO) return;
    let live = true;
    api<SimilarDoubt[]>(`/api/doubts/${encodeURIComponent(doubt.id)}/similar`).then((x) => live && setList(x), () => live && setList([]));
    return () => { live = false; };
  }, [doubt.id]);
  // Demo has no vector index: questions on the same assignment stand in.
  const shown = DEMO
    ? s.doubts.filter((d) => d.id !== doubt.id && d.classId === doubt.classId && d.assignmentId && d.assignmentId === doubt.assignmentId)
      .map((d) => ({ id: d.id, question: d.lastMessage ?? "", questionRef: d.questionRef, assignmentTitle: d.assignmentTitle, state: d.state, createdAt: d.createdAt }))
    : list;
  if (!shown?.length) return null;
  return (
    <section aria-labelledby={`similar-${doubt.id}`} className="rounded-lg border-2 border-dashed border-ink/40 p-3">
      <h3 id={`similar-${doubt.id}`} className="text-sm font-semibold">Similar questions in this class</h3>
      <p className="text-xs text-ink-2">A suggestion from the wording. Students never see this list.</p>
      <ul className="mt-2 space-y-2">
        {shown.map((x) => (
          <li key={x.id} className="text-sm">
            <span className="block">“{x.question}”</span>
            <span className="text-xs text-ink-2">{[x.assignmentTitle, x.questionRef].filter(Boolean).join(" · ") || "General"} · {ago(ms(x.createdAt))}</span>
            {onOpen && <button type="button" className="ml-2 min-h-11 text-xs font-semibold underline" onClick={() => onOpen(x.id)}>Open that conversation</button>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Thread({ doubt, onOpen }: { doubt: Doubt; onOpen?: (id: string) => void }) {
  const s = useStore();
  const staff = isStaff(s.me?.role);
  // The draft survives a dropped connection or a closed drawer until it is sent.
  const draftKey = `hallpass.doubt-draft.${doubt.id}`;
  const [body, setBodyRaw] = useState(() => sessionStorage.getItem(draftKey) ?? "");
  const setBody = (v: string) => { setBodyRaw(v); if (v) sessionStorage.setItem(draftKey, v); else sessionStorage.removeItem(draftKey); };
  const [stillStuck, setStillStuck] = useState(false);
  const [internal, setInternal] = useState(false);
  const [when, setWhen] = useState(nextSchoolDay);
  const reply = useMutation(write(remote.replyDoubt, actions.replyDoubt));
  const move = useMutation(write(remote.transitionDoubt, actions.transitionDoubt));
  const { msgs: loaded, error } = useMessages(doubt, staff);
  const msgs = [...(loaded ?? [])].sort((x, y) => x.at.localeCompare(y.at));
  const a = s.assignments.find((x) => x.id === doubt.assignmentId);
  const st = doubtStatus(doubt);
  return (
    <div className="space-y-4">
      <p className="text-sm text-ink-2">{a ? `${a.subject}: ${a.title}` : doubt.assignmentTitle ?? "General"}{doubt.questionRef ? ` · ${doubt.questionRef}` : ""}</p>
      <p><Tag tone={st.tone}>{st.text}</Tag></p>
      {staff && <Similar doubt={doubt} onOpen={onOpen} />}
      {error && <ProblemNotice compact problem={error} />}
      {!DEMO && !loaded && !error && <p className="text-ink-2" role="status">Loading the conversation…</p>}
      <ol className="space-y-2">
        {msgs.map((m) => (
          <li key={m.id} className={cx("rounded-lg border-2 p-3", m.internal ? "border-dashed border-ink/40 bg-paper" : m.authorId === doubt.studentId ? "border-ink bg-white" : "border-ink bg-bus-soft")}>
            <p className="text-xs text-ink-2">{author(s, m, doubt)} · {ago(ms(m.at))}{m.internal && " · note for staff only"}</p>
            <p className="mt-1 whitespace-pre-wrap">{m.body}</p>
          </li>
        ))}
      </ol>
      {!staff && !stillStuck && (doubt.state === "answered" || doubt.state === "resolved") && (
        <Button tone="bus" onClick={() => setStillStuck(true)}>Still need help</Button>
      )}
      {(staff ? doubt.state !== "resolved" : doubt.state !== "resolved" && doubt.state !== "answered" || stillStuck) && (
        <form className="space-y-2" onSubmit={async (e) => {
          e.preventDefault();
          // A resolved doubt reopens first, so the follow-up lands in the same thread.
          if (!staff && doubt.state === "resolved" && !(await move.run(doubt.id, "reopen"))) return;
          if (await reply.run(doubt.id, body.trim(), internal)) { setBody(""); setInternal(false); setStillStuck(false); }
        }}>
          <Field label={staff ? "Reply" : stillStuck ? "What's still unclear?" : "Add to your doubt"}><Textarea rows={3} required value={body} onChange={(e) => setBody(e.target.value)} /></Field>
          {staff && <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="size-5 accent-ink" checked={internal} onChange={(e) => setInternal(e.target.checked)} />Note for staff only (the student won't see it)</label>}
          {reply.error && <ProblemNotice compact problem={reply.error} />}
          <Button loading={reply.pending} disabled={!body.trim()}>{reply.pending ? "Sending…" : internal ? "Save note" : "Send"}</Button>
          {reply.error && <p className="text-sm text-ink-2">Your message is kept here. Send it again when you're back online.</p>}
        </form>
      )}
      <div className="flex flex-wrap gap-2 border-t-2 border-rule pt-4">
        {staff && doubt.state === "open" && <Button tone="ghost" loading={move.pending && move.pendingArgs?.[1] === "acknowledge"} disabled={move.pending} onClick={() => void move.run(doubt.id, "acknowledge")}>{move.pending && move.pendingArgs?.[1] === "acknowledge" ? "Saving…" : "Mark as seen"}</Button>}
        {staff && doubt.state !== "resolved" && (
          <span className="flex flex-wrap items-end gap-2">
            <Field label="Lesson on"><Input type="date" value={when} min={new Date().toLocaleDateString("en-CA")} onChange={(e) => setWhen(e.target.value)} /></Field>
            <Button tone="ghost" loading={move.pending && move.pendingArgs?.[1] === "schedule"} disabled={move.pending} onClick={() => void move.run(doubt.id, "schedule", when)}>{move.pending && move.pendingArgs?.[1] === "schedule" ? "Scheduling…" : "Plan for next lesson"}</Button>
          </span>
        )}
        {doubt.state !== "resolved" && <Button tone="go" loading={move.pending && move.pendingArgs?.[1] === "resolve"} disabled={move.pending} onClick={() => void move.run(doubt.id, "resolve")}>{move.pending && move.pendingArgs?.[1] === "resolve" ? "Resolving…" : staff ? "Resolve" : "My doubt is cleared"}</Button>}
        {doubt.state === "resolved" && <Button tone="ghost" loading={move.pending && move.pendingArgs?.[1] === "reopen"} disabled={move.pending} onClick={() => void move.run(doubt.id, "reopen")}>{move.pending && move.pendingArgs?.[1] === "reopen" ? "Reopening…" : "Reopen"}</Button>}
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
  const shown = doubts.filter((d) => filter === "all" || d.state !== "resolved").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const sel = s.doubts.find((d) => d.id === openId);
  return (
    <>
      <div role="group" aria-label="Show" className="mb-3 flex gap-1">
        {(["active", "all"] as const).map((f) => <Button key={f} tone={filter === f ? "ink" : "ghost"} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f === "active" ? "Needs attention" : "All"}</Button>)}
      </div>
      {shown.length === 0 ? <Empty title={empty} /> : (
        <ul className="space-y-2">
          {shown.map((d) => {
            const st = doubtStatus(d), a = s.assignments.find((x) => x.id === d.assignmentId);
            return (
              <li key={d.id}>
                <button type="button" onClick={() => setOpenId(d.id)} className={cx("block w-full rounded-lg border-2 border-ink bg-white p-4 text-left shadow-slip-sm hover:bg-bus-soft", d.state === "open" && "border-pen")}>
                  <span className="flex flex-wrap items-baseline justify-between gap-2"><span className="font-semibold">{d.studentName}</span><span className="text-xs text-ink-2">{ago(ms(d.updatedAt))}</span></span>
                  <span className="block text-sm text-ink-2">{a ? `${a.subject}: ${a.title}` : d.assignmentTitle ?? "General"}{d.questionRef ? ` · ${d.questionRef}` : ""}</span>
                  {d.lastMessage && <span className="mt-1 line-clamp-2 block">{d.lastMessage}</span>}
                  <span className="mt-2 block"><Tag tone={st.tone}>{st.text}</Tag></span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <Drawer open={!!sel} onClose={() => setOpenId(null)} title={sel ? `${sel.studentName}'s doubt` : ""}>{sel && <Thread key={sel.id} doubt={sel} onOpen={setOpenId} />}</Drawer>
    </>
  );
}

/** Record a spoken question; the words land in the box for the student to fix before sending. */
function VoiceQuestion({ onText }: { onText: (text: string) => void }) {
  const [state, setState] = useState<"idle" | "recording" | "working">("idle");
  const [note, setNote] = useState("");
  const rec = useRef<MediaRecorder | null>(null);
  if (typeof MediaRecorder === "undefined") return null;
  const start = async () => {
    setNote("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks: Blob[] = [];
      const r = new MediaRecorder(stream);
      r.ondataavailable = (e) => chunks.push(e.data);
      r.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        setState("working");
        const blob = new Blob(chunks, { type: r.mimeType || "audio/webm" });
        try {
          const form = new FormData(); form.append("file", new File([blob], "question", { type: blob.type }));
          const { text } = DEMO ? await mockRequest(() => ({ text: "How do I find a common denominator for Q3?" }), 900) : await api<TranscribeRes>("/api/doubts/transcribe", { method: "POST", body: form });
          if (text) { onText(text); setNote("Check the words, fix anything that's wrong, then send."); }
          else setNote("I couldn't hear any words. Try again closer to the phone, or type it.");
        } catch { setNote("I couldn't make out the recording. Type your question instead."); }
        setState("idle");
      };
      rec.current = r; r.start(); setState("recording");
    } catch { setNote("Hallpass can't use the microphone here. Type your question instead."); }
  };
  return (
    <div className="flex flex-wrap items-center gap-3">
      {state === "recording"
        ? <Button type="button" tone="pen" onClick={() => rec.current?.stop()}>Stop and use it</Button>
        : <Button type="button" tone="ghost" disabled={state === "working"} onClick={() => void start()}>{state === "working" ? "Writing it down…" : "Say it instead"}</Button>}
      <p role="status" className="text-sm text-ink-2">{state === "recording" ? "Listening… speak your question." : note}</p>
    </div>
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
  const m = useMutation(write(remote.raiseDoubt, actions.raiseDoubt));
  const me = s.me?.studentId ?? s.me?.userId ?? "";
  const mine = s.doubts.filter((d) => d.studentId === me).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const work = s.workItems.filter((w) => w.studentId === me).map((w) => s.assignments.find((a) => a.id === w.assignmentId)!).filter(Boolean);
  const sel = mine.find((d) => d.id === openId);
  return (
    <>
      <PageHeader title="Doubts" />
      <form className="mb-8 space-y-3 rounded-lg border-2 border-ink bg-white p-5 shadow-slip" onSubmit={async (e) => {
        e.preventDefault();
        // Only link an assignment that is actually this student's work.
        const linked = work.some((x) => x.id === assignmentId) ? assignmentId : undefined;
        if (await m.run({ assignmentId: linked, questionRef: ref.trim() || undefined, body: body.trim() })) {
          setSent("Sent to your teacher. You'll see their answer here and in Telegram."); setBody(""); setRef("");
        }
      }}>
        <h2 className="text-lg font-extrabold">Ask a doubt</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="About"><Select value={assignmentId} onChange={(e) => setAssignmentId(e.target.value)}><option value="">Something general</option>{work.map((a) => <option key={a.id} value={a.id}>{a.subject}: {a.title}</option>)}</Select></Field>
          <Field label="Which question or part (optional)"><Input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="Q9" maxLength={60} /></Field>
        </div>
        <Field label="Your doubt" hint="Say what you tried. A voice note in Telegram works too."><Textarea rows={3} required value={body} onChange={(e) => { setBody(e.target.value); setSent(""); }} /></Field>
        <VoiceQuestion onText={(text) => { setBody(body.trim() ? `${body.trim()} ${text}` : text); setSent(""); }} />
        {m.error && <ProblemNotice compact problem={m.error} />}
        <div className="flex flex-wrap items-center gap-3">
          <Button tone="bus" loading={m.pending} disabled={!body.trim()}>{m.pending ? "Sending…" : "Send to my teacher"}</Button>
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
                  <span className="block font-semibold">{a ? `${a.subject}: ${a.title}` : d.assignmentTitle ?? "General"}{d.questionRef ? ` · ${d.questionRef}` : ""}</span>
                  <span className="mt-1 block"><Tag tone={st.tone}>{st.text}</Tag> <span className="text-xs text-ink-2">{ago(ms(d.updatedAt))}</span></span>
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


/** Teacher Inbox: what needs an answer first, then what's planned, then what was answered this week. */
export function TriageInbox({ doubts, classes }: { doubts: Doubt[]; classes: { id: string; name: string }[] }) {
  const s = useStore();
  const [classId, setClassId] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [together, setTogether] = useState(false);
  const shown = doubts.filter((d) => !classId || d.classId === classId);
  const buckets = triage(shown);
  const sel = s.doubts.find((d) => d.id === openId);
  const about = (d: Doubt) => { const a = s.assignments.find((x) => x.id === d.assignmentId); return `${a ? `${a.subject}: ${a.title}` : d.assignmentTitle ?? "General question"}${d.questionRef ? ` · ${d.questionRef}` : ""}`; };
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const owed = buckets.new.length + buckets.waiting.length;
  return (
    <>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <p className="text-ink-2">{owed === 0 ? "Nobody is waiting on you." : `${owed} ${owed === 1 ? "student is" : "students are"} waiting on you.`}</p>
        {classes.length > 1 && <Field label="Class"><Select value={classId} onChange={(e) => { setClassId(e.target.value); setPicked([]); }}><option value="">All my classes</option>{classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>}
      </div>
      {(Object.keys(BUCKETS) as Bucket[]).map((b) => (
        <section key={b} aria-labelledby={`bucket-${b}`} className="mb-8">
          <h2 id={`bucket-${b}`} className="mb-1 text-xl font-black">{BUCKETS[b].title} <span className="font-mono text-sm font-normal text-ink-2">{buckets[b].length}</span></h2>
          <p className="mb-3 text-sm text-ink-2">{BUCKETS[b].next}</p>
          {buckets[b].length === 0 ? <p className="rounded-md border-2 border-dashed border-rule p-4 text-sm text-ink-2">Nothing here.</p> : (
            <ul className="space-y-2">
              {buckets[b].map((d) => {
                const groupable = b === "new" || b === "waiting";
                return (
                  <li key={d.id} className={cx("flex items-stretch gap-2 rounded-lg border-2 bg-white shadow-slip-sm", b === "new" ? "border-pen" : "border-ink")}>
                    {groupable && (
                      <label className="flex min-w-11 cursor-pointer items-center justify-center border-r-2 border-rule px-2">
                        <input type="checkbox" className="size-5 accent-ink" checked={picked.includes(d.id)} onChange={() => toggle(d.id)} aria-label={`Answer ${d.studentName}'s question together with others`} />
                      </label>
                    )}
                    <button type="button" onClick={() => setOpenId(d.id)} className="min-w-0 flex-1 p-4 text-left hover:bg-bus-soft">
                      <span className="flex flex-wrap items-baseline justify-between gap-2"><span className="font-semibold">{d.studentName}</span><span className="text-xs text-ink-2">{ago(ms(d.updatedAt))}</span></span>
                      <span className="block text-sm text-ink-2">{s.classes.find((c) => c.id === d.classId)?.name ?? "Class"} · {about(d)}</span>
                      {d.lastMessage && <span className="mt-1 line-clamp-2 block">{d.lastMessage}</span>}
                      {b === "planned" && <span className="mt-2 block"><Tag tone="bus">{doubtStatus(d).text}</Tag></span>}
                    </button>
                    {d.assignmentId && <Link to={`/teacher/work/${d.assignmentId}`} className="hidden items-center border-l-2 border-rule px-3 text-sm font-semibold underline sm:flex">Open the work</Link>}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      ))}
      {picked.length > 0 && (
        <div className="sticky bottom-20 z-10 flex flex-wrap items-center justify-between gap-3 rounded-lg border-2 border-ink bg-bus p-3 shadow-slip lg:bottom-4">
          <span className="font-semibold">{picked.length} {picked.length === 1 ? "question" : "questions"} chosen</span>
          <span className="flex gap-2">
            <Button tone="ghost" onClick={() => setPicked([])}>Clear</Button>
            <Button disabled={picked.length < 2} onClick={() => setTogether(true)}>Answer together</Button>
          </span>
        </div>
      )}
      <Drawer open={!!sel} onClose={() => setOpenId(null)} title={sel ? `${sel.studentName}'s question` : ""}>{sel && <Thread key={sel.id} doubt={sel} onOpen={setOpenId} />}</Drawer>
      <Drawer open={together} onClose={() => setTogether(false)} title="Answer together">
        {together && <AnswerTogether doubts={s.doubts.filter((d) => picked.includes(d.id))} about={about} onDone={() => { setTogether(false); setPicked([]); }} />}
      </Drawer>
    </>
  );
}

/** One explanation, sent into each student's own thread. Nobody sees who else asked or what they wrote. */
function AnswerTogether({ doubts, about, onDone }: { doubts: Doubt[]; about: (d: Doubt) => string; onDone: () => void }) {
  const [title, setTitle] = useState(() => about(doubts[0]!));
  const [body, setBody] = useState("");
  const [preview, setPreview] = useState(false);
  const shared = new Set(doubts.map((d) => d.assignmentId)).size === 1 ? doubts[0]!.assignmentId ?? undefined : undefined;
  const m = useMutation(write(remote.answerTogether, (ids: string[], _t: string, text: string, _a?: string) => ids.forEach((id) => actions.replyDoubt(id, text, false))));
  return (
    <div className="space-y-4">
      <div>
        <p className="text-sm font-semibold">Questions</p>
        <ul className="mt-1 space-y-1 text-sm">{doubts.map((d) => <li key={d.id} className="rounded-md bg-paper p-2"><span className="font-semibold">{d.studentName}</span> · {about(d)}{d.lastMessage && <span className="block text-ink-2">“{d.lastMessage}”</span>}</li>)}</ul>
      </div>
      {!preview ? (
        <>
          <Field label="Topic, for your own list"><Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} /></Field>
          <Field label="Your explanation" hint="Write it for the whole group. Don't name a student."><Textarea rows={6} value={body} onChange={(e) => setBody(e.target.value)} /></Field>
          <Button disabled={!body.trim() || !title.trim()} onClick={() => setPreview(true)}>Preview</Button>
        </>
      ) : (
        <>
          <div className="rounded-lg border-2 border-ink bg-bus-soft p-4">
            <p className="font-mono text-xs uppercase tracking-wider text-ink-2">Each student sees</p>
            <p className="mt-2 whitespace-pre-wrap">{body.trim()}</p>
          </div>
          <p className="text-sm text-ink-2">This goes to {doubts.length} students, each in their own conversation. They don't see who else asked or what anyone else wrote.</p>
          {m.error && <ProblemNotice compact problem={m.error} />}
          <div className="flex gap-2">
            <Button tone="bus" loading={m.pending} onClick={async () => { if (await m.run(doubts.map((d) => d.id), title.trim(), body.trim(), shared)) onDone(); }}>{m.pending ? "Sending…" : `Send to ${doubts.length} students`}</Button>
            <Button tone="ghost" disabled={m.pending} onClick={() => setPreview(false)}>Edit</Button>
          </div>
        </>
      )}
    </div>
  );
}
