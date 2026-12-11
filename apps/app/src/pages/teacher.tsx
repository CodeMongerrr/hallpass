import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { BriefList, BriefReview, BriefStart } from "./briefs";
import { WhatChangedToday, useDayChanges } from "./day-changes";
import { actions, getState, useStore, write, type State } from "../lib/store";
import { ApiProblem, DEMO, mockWrite, useMutation } from "../lib/api";
import { MISSING, remote } from "../lib/remote";
import { AssignmentReminders } from "./reminders";
import { SUBJECTS } from "../mocks/data";
import type { Feedback, Proposal, Submission, WorkState } from "../mocks/types";
import { ago, dayAround, minuteOf, schoolDate, schoolMinute, toMin } from "../lib/tracker";
import { ClassAttendance, ClassAttendanceHistory } from "./attendance";
import { DoubtList, TriageInbox } from "./doubts";
import { UnderstandingPanel } from "./understanding";
import { LessonCompletion } from "./lessons";
import { useAttempts } from "../lib/submissions";
import { resolve, targets, type Audience } from "../lib/audience";
import { saveGroup, useAudiencePreview, useGroups } from "../lib/groups";
import { AudiencePicker, StudentChecklist } from "../ui/AudiencePicker";
import { Button, Card, Drawer, Empty, Field, Input, LinkButton, NotYet, PageHeader, ProblemNotice, Select, StatePill, Tabs, Tag, Textarea, WORK, cx, fmtDue, plural } from "../ui/kit";

const COLUMNS: WorkState[] = ["assigned", "in_progress", "blocked", "submitted", "revision_requested", "completed"];
const meId = (s: State) => s.me?.userId ?? "t_rao";
const myClasses = (s: State) => s.classes.filter((c) => c.teacherIds.includes(meId(s)));

// In demo mode nobody else is moving cards, so nudge one forward now and then to show the board is live.
function useDemoActivity(enabled: boolean, assignmentId: string, onMove: (msg: string) => void) {
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => {
      const s = getState();
      const w = s.workItems.find((x) => x.assignmentId === assignmentId && (x.state === "assigned" || x.state === "in_progress"));
      if (!w) return;
      const to: WorkState = w.state === "assigned" ? "in_progress" : "submitted";
      actions.moveWork(w.id, to);
      onMove(`${s.students.find((x) => x.id === w.studentId)?.name} → ${WORK[to].label}`);
    }, 12_000);
    return () => clearInterval(t);
  }, [enabled, assignmentId, onMove]);
}

/** One assignment's board: who is where, live. Reached from Academic work or a class. */
export function TeacherAssignment({ tab = "submissions" }: { tab?: "submissions" | "doubts" | "reminders" }) {
  const s = useStore();
  const { id: assignmentId = "" } = useParams();
  const [toast, setToast] = useState("");
  const onMove = useMemo(() => (m: string) => setToast(m), []);
  useDemoActivity(s.liveStatus === "mock", assignmentId, onMove);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(""), 4000); return () => clearTimeout(t); }, [toast]);

  const a = mine(s).find((x) => x.id === assignmentId); // only the teacher's own classes
  const items = s.workItems.filter((w) => w.assignmentId === assignmentId);
  const loading = s.sync.status === "loading"; // a newer reload can still be bringing this assignment in
  const toMark = items.filter((w) => w.state === "submitted").length;
  const cls = s.classes.find((c) => c.id === a?.classId)?.name;

  return (
    <>
      <p className="mb-2"><Link to="/teacher/work" className="inline-flex items-center text-sm underline">← Academic work</Link></p>
      <PageHeader kicker={a ? `${cls ? `${cls} · ` : ""}${a.subject}` : "Assignment"} title={a ? a.title : loading ? "Loading…" : "Not found"} />
      {a && <p className="mb-4 text-sm text-ink-2">Due {fmtDue(a.dueAt)} · {toMark} to mark · {items.filter((w) => w.state === "completed").length}/{items.length} done</p>}
      {a && tab === "submissions" && <UnderstandingPanel assignmentId={a.id} />}
      {a && <Tabs items={[[`/teacher/work/${a.id}`, "Submissions"], [`/teacher/work/${a.id}/doubts`, "Doubts", s.doubts.filter((d) => d.assignmentId === a.id && d.state === "open").length], [`/teacher/work/${a.id}/reminders`, "Reminders"]]} />}
      {a && tab === "reminders" && <AssignmentReminders assignmentId={a.id} />}
      {a && tab === "doubts" && <DoubtList doubts={s.doubts.filter((d) => d.assignmentId === a.id)} empty="No doubts on this assignment" />}
      {tab !== "submissions" || (!a && loading) ? null : !a ? <Empty title="Nothing published for this class">Forward a brief to the bot or create one here.</Empty> : (
        <div className="-mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-4 sm:mx-0 sm:px-0 xl:grid xl:grid-cols-6 xl:overflow-visible">
          {COLUMNS.map((col) => {
            const cards = items.filter((w) => w.state === col);
            return (
              <section key={col} aria-label={WORK[col].label} className={cx("w-[78vw] max-w-72 shrink-0 snap-start rounded-lg border-2 p-2 xl:w-auto xl:max-w-none", col === "blocked" && cards.length ? "border-pen bg-pen-soft/60" : "border-ink/20 bg-white/50")}>
                <h2 className="mb-2 flex items-center justify-between px-1 font-display font-extrabold"><span><span aria-hidden>{WORK[col].glyph} </span>{WORK[col].label}</span><span className="tabular-nums text-ink-2">{cards.length}</span></h2>
                <ul className="space-y-2">
                  {cards.map((w) => {
                    const st = s.students.find((x) => x.id === w.studentId)!;
                    const body = (
                      <>
                        <p className="font-semibold">{st.name}{!st.linked && <span className="ml-1 text-xs font-normal text-pen">· no chat app linked</span>}</p>
                        {w.blockedReason && <p className="mt-1 text-sm text-pen">“{w.blockedReason}”</p>}
                        <p className="mt-1 text-xs text-ink-2">{ago(w.lastActivityAt)}</p>
                      </>
                    );
                    return (
                      <li key={w.id}>
                        {col === "submitted" || col === "revision_requested" || col === "completed"
                          ? <Link to={`/teacher/work/submission/${w.id}`} className="block rounded-md border-2 border-ink bg-white p-2.5 shadow-slip-sm hover:bg-bus-soft">{body}{col === "submitted" && <span className="mt-1 inline-block text-sm font-semibold underline">Mark it</span>}</Link>
                          : <div className="rounded-md border-2 border-ink bg-white p-2.5">{body}</div>}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}
      <div role="status" aria-live="polite" className={cx("fixed bottom-4 left-1/2 -translate-x-1/2 rounded-md border-2 border-ink bg-ink px-4 py-2 text-sm font-semibold text-bus shadow-slip transition-opacity", toast ? "opacity-100" : "pointer-events-none opacity-0")}>{toast}</div>
    </>
  );
}

export function TeacherReviewList() {
  const s = useStore();
  if (!DEMO) return <><WorkHeader /><BriefList /></>;
  const mine = s.proposals.filter((p) => p.requestedBy === meId(s));
  return (
    <>
      <WorkHeader />
      {mine.length === 0 ? <Empty title="Nothing to review">Forward a brief to @hallpass_aibot and it shows up here.</Empty> : (
        <ul className="space-y-3">
          {mine.map((p) => (
            <li key={p.id}><Link to={`/teacher/work/review/${p.id}`} className="flex items-center justify-between gap-3 rounded-lg border-2 border-ink bg-white p-4 shadow-slip-sm hover:bg-bus-soft">
              <span><span className="block font-semibold">{p.documentName}</span><span className="text-sm text-ink-2">{ago(p.createdAt)} · {p.fields.length} fields</span></span>
              <Tag tone={p.state === "committed" ? "go" : p.state === "rejected" ? "plain" : "pen"}>{p.state === "needs_clarification" ? "questions" : p.state === "committed" ? "published" : p.state}</Tag>
            </Link></li>
          ))}
        </ul>
      )}
    </>
  );
}

/** Wrap each field's source quote in a <mark> inside the original text. */
function Highlighted({ text, fields, active }: { text: string; fields: Proposal["fields"]; active?: string }) {
  const marks = fields.filter((f) => f.sourceQuote).map((f) => ({ key: f.key, q: f.sourceQuote!, i: text.indexOf(f.sourceQuote!) })).filter((m) => m.i >= 0).sort((a, b) => a.i - b.i);
  const out: ReactNode[] = [];
  let pos = 0;
  for (const m of marks) {
    if (m.i < pos) continue; // overlapping quotes: first one wins
    out.push(text.slice(pos, m.i), <mark key={m.key} id={`q-${m.key}`} className="quote" data-active={active === m.key}>{m.q}</mark>);
    pos = m.i + m.q.length;
  }
  out.push(text.slice(pos));
  return <div className="whitespace-pre-wrap font-mono text-sm leading-relaxed">{out}</div>;
}

export function dueSameDay(s: State, classId: string, due: number, exceptId?: string) {
  const d = new Date(due).toDateString();
  return s.assignments.filter((a) => a.id !== exceptId && a.classId === classId && a.state === "published" && new Date(a.dueAt).toDateString() === d);
}

function CollisionWarning({ classId, due, onMove }: { classId: string; due: number; onMove?: (t: number) => void }) {
  const s = useStore();
  const same = dueSameDay(s, classId, due);
  if (same.length < 2) return null;
  let next = due + 86_400_000;
  while (dueSameDay(s, classId, next).length >= 2 || [0, 6].includes(new Date(next).getDay())) next += 86_400_000;
  const cls = s.classes.find((c) => c.id === classId)?.name;
  return (
    <div role="alert" className="rounded-md border-2 border-pen bg-pen-soft p-3 text-sm">
      <p className="font-semibold text-pen">{cls} already has {same.length} things due {new Date(due).toLocaleDateString([], { weekday: "long" })}.</p>
      <p className="mt-1">{same.map((a) => `${a.subject}: ${a.title}`).join(" · ")}</p>
      {onMove && <Button tone="ghost" className="mt-2" type="button" onClick={() => onMove(next)}>Move to {new Date(next).toLocaleDateString([], { weekday: "long", day: "numeric" })}</Button>}
    </div>
  );
}

export function TeacherReview() {
  if (!DEMO) return <BriefReview />;
  return <ProposalReview />;
}
function ProposalReview() {
  const { id } = useParams();
  const s = useStore(), nav = useNavigate();
  const p = s.proposals.find((x) => x.id === id);
  const [active, setActive] = useState<string>();
  const m = useMutation(mockWrite("POST /api/proposals/:id/decision", actions.decideProposal));
  if (!p) return <Empty title="Not found" />;
  const open = p.questions.filter((q) => !q.answer).length;
  const done = p.state === "committed" || p.state === "rejected";
  const draft = s.assignments.find((a) => a.id === "a_draft");
  const focus = (key: string) => { setActive(key); document.getElementById(`q-${key}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }); };

  return (
    <>
      <p className="mb-2"><Link to="/teacher/work/briefs" className="inline-flex items-center text-sm underline">← Briefs to review</Link></p>
      <PageHeader kicker={`${p.documentName} · trace ${p.correlationId}`} title="Check what I read">
        {!done && <>
          <Button tone="ghost" loading={m.pending && m.pendingArgs?.[1] === false} disabled={m.pending} onClick={async () => { if (await m.run(p.id, false)) nav("/teacher/work/briefs"); }}>{m.pending && m.pendingArgs?.[1] === false ? "Discarding…" : "Discard"}</Button>
          <Button tone="go" loading={m.pending && m.pendingArgs?.[1] === true} disabled={open > 0 || m.pending} onClick={() => void m.run(p.id, true)}>{open ? `Answer ${open} question${open > 1 ? "s" : ""} first` : m.pending && m.pendingArgs?.[1] === true ? "Publishing…" : "Approve and publish"}</Button>
        </>}
      </PageHeader>
      {m.error && <div className="mb-4"><ProblemNotice compact problem={m.error} /></div>}
      {done && <p role="status" className={cx("mb-4 rounded-md border-2 p-3 font-semibold", p.state === "committed" ? "border-go bg-go-soft text-go" : "border-ink bg-paper")}>{p.state === "committed" ? "Published. The class group gets a new topic and students are told in DM." : "Discarded. Nothing was sent."}</p>}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card className="p-5 lg:sticky lg:top-16 lg:max-h-[80vh] lg:overflow-auto">
          <h2 className="mb-3 font-mono text-xs uppercase tracking-wider text-ink-2">Original</h2>
          <Highlighted text={p.documentText} fields={p.fields} active={active} />
        </Card>
        <div className="space-y-6">
          {p.questions.length > 0 && (
            <Card className={cx("p-5", open > 0 && "border-pen")}>
              <h2 className="text-lg font-extrabold">{open ? "I need you to decide" : "Your answers"}</h2>
              <ol className="mt-3 space-y-4">
                {p.questions.map((q) => (
                  <li key={q.id}>
                    <p className="font-semibold">{q.question}</p>
                    <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label={q.question}>
                      {q.options?.map((o) => <Button key={o} disabled={done} tone={q.answer === o ? "ink" : "ghost"} aria-pressed={q.answer === o} onClick={() => actions.answerQuestion(p.id, q.id, o)}>{o}</Button>)}
                    </div>
                  </li>
                ))}
              </ol>
            </Card>
          )}
          <Card className="p-5">
            <h2 className="text-lg font-extrabold">Fields</h2>
            <p className="text-sm text-ink-2">Focus a field to see the line it came from. Anything under 75% sure is marked.</p>
            <ul className="mt-3 space-y-3">
              {p.fields.map((f) => {
                const low = f.confidence < 0.75;
                return (
                  <li key={f.key} onMouseEnter={() => setActive(f.key)} onFocus={() => focus(f.key)} className={cx("rounded-md border-2 p-3", active === f.key ? "border-ink bg-bus-soft" : "border-rule")}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold">{f.label}</span>
                      <span className={cx("font-mono text-xs", low ? "font-semibold text-pen" : "text-ink-2")}>{low && "check this · "}{Math.round(f.confidence * 100)}%</span>
                    </div>
                    {f.key === "instructions"
                      ? <Textarea disabled={done} aria-label={f.label} rows={3} defaultValue={f.value} onBlur={(e) => e.target.value !== f.value && actions.editField(p.id, f.key, e.target.value)} className={cx("mt-1", low && "border-pen")} />
                      : <Input disabled={done} aria-label={f.label} defaultValue={f.value} onBlur={(e) => e.target.value !== f.value && actions.editField(p.id, f.key, e.target.value)} className={cx("mt-1", low && "border-pen")} />}
                    {f.sourceQuote && <p className="mt-1 text-xs text-ink-2">From: “{f.sourceQuote}”</p>}
                  </li>
                );
              })}
            </ul>
          </Card>
          {draft && <CollisionWarning classId={p.classId} due={draft.dueAt} />}
        </div>
      </div>
    </>
  );
}

const toLocalInput = (t: number) => { const d = new Date(t - new Date(t).getTimezoneOffset() * 60_000); return d.toISOString().slice(0, 16); };

export function TeacherNew() {
  const [q] = useSearchParams();
  const fromBrief = !DEMO && q.get("from") === "brief";
  const tabs = !DEMO && (
    <div role="group" aria-label="How to start" className="mb-4 flex flex-wrap gap-2">
      <LinkButton to={`/teacher/work/new?from=brief${q.get("classId") ? `&classId=${encodeURIComponent(q.get("classId")!)}` : ""}`} tone={fromBrief ? "ink" : "ghost"}>Start from a brief</LinkButton>
      <LinkButton to="/teacher/work/new" tone={fromBrief ? "ghost" : "ink"}>Write an assignment</LinkButton>
    </div>
  );
  if (fromBrief) return <><PageHeader kicker="Upload a PDF, Word file or photo, or paste the text" title="New assignment" />{tabs}<BriefStart classId={q.get("classId") ?? undefined} /></>;
  return <ManualNew tabs={tabs} prefill={q} />;
}

/** The manual form; a brief that couldn't be read opens it prefilled from the query string. */
function ManualNew({ tabs, prefill }: { tabs: ReactNode; prefill: URLSearchParams }) {
  const s = useStore(), nav = useNavigate();
  const classes = myClasses(s);
  const [classId, setClassIdRaw] = useState(classes.find((c) => c.id === prefill.get("classId"))?.id ?? classes.find((c) => c.id === "c_7b")?.id ?? classes[0]?.id ?? "");
  const [audience, setAudience] = useState<Audience>({ mode: "class" });
  const m = useMutation(write(remote.createAssignment, actions.createAssignment));
  const [stale, setStale] = useState("");
  const grp = useGroups(classId);
  const setClassId = (id: string) => { setClassIdRaw(id); setAudience({ mode: "class" }); setStale(""); };
  const recipients = resolve(audience, classId, s.students, grp.groups);
  const pv = useAudiencePreview(classId, audience, s.students, grp.groups);
  const count = pv.counts?.recipients ?? 0;
  const pickAudience = (a: Audience) => { setAudience(a); setStale(""); };
  const publish = async () => {
    if (!pv.counts || !count) return false;
    return m.run({ classId, subject, title, instructions, dueAt: due, targets: targets(audience, classId), audienceHash: pv.counts.audienceHash, studentIds: audience.mode === "class" ? undefined : recipients });
  };
  // The server refused a stale preview: recount, say what changed, and let the teacher publish again.
  useEffect(() => {
    if (m.error?.code !== "audience_changed") return;
    const was = count;
    void pv.refresh().then((now) => setStale(`Someone changed a group since you looked: it now reaches ${now?.recipients ?? "a different number of"} ${now?.recipients === 1 ? "student" : "students"}, not ${was}. Check the list, then publish again.`));
    void grp.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m.error]);
  // Default to the busiest upcoming day so the collision warning shows in the demo.
  const busiest = s.assignments.filter((a) => a.classId === classId && a.dueAt > Date.now()).sort((a, b) => a.dueAt - b.dueAt)[0]?.dueAt ?? Date.now() + 2 * 86_400_000;
  const [due, setDue] = useState(() => { const p = Date.parse(prefill.get("dueAt") ?? ""); if (p) return p; const d = new Date(busiest); d.setHours(9, 0, 0, 0); return d.getTime(); });
  const [title, setTitle] = useState(prefill.get("title") ?? "");
  // The teacher's own subjects come first and the first is the default (a Maths teacher shouldn't start on Science).
  const mine = s.teachers.find((t) => t.id === s.me?.userId)?.subjects ?? [];
  const subjects = [...new Set([...mine, ...SUBJECTS])];
  const [subject, setSubject] = useState<string>(subjects[0] ?? "Other");
  const [instructions, setInstructions] = useState(prefill.get("instructions") ?? "");
  return (
    <>
      <PageHeader kicker="Or forward a PDF or photo of the brief to @hallpass_aibot" title="New assignment" />
      {tabs}
      <form className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_320px]" onSubmit={async (e) => { e.preventDefault(); if (await publish()) nav("/teacher/work"); }}>
        <Card className="space-y-4 p-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Class"><Select value={classId} onChange={(e) => setClassId(e.target.value)}>{classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>
            <Field label="Subject"><Select value={subject} onChange={(e) => setSubject(e.target.value)}>{subjects.map((x) => <option key={x}>{x}</option>)}</Select></Field>
          </div>
          <AudiencePicker classId={classId} students={s.students} groups={grp.groups} groupsAvailable={grp.available} value={audience} onChange={pickAudience} counts={pv.counts} />
          {stale && <p role="alert" className="rounded-md bg-pen-soft p-3 text-sm font-semibold text-pen">{stale}</p>}
          <Field label="Title"><Input required value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Food chains poster" /></Field>
          <Field label="What students should do" hint="Students see this in chat, so keep it to what they need."><Textarea required rows={5} value={instructions} onChange={(e) => setInstructions(e.target.value)} /></Field>
          <Field label="Due"><Input type="datetime-local" required value={toLocalInput(due)} onChange={(e) => setDue(new Date(e.target.value).getTime())} /></Field>
          <CollisionWarning classId={classId} due={due} onMove={setDue} />
        </Card>
        <div className="space-y-4">
          <Card className="bg-bus-soft p-5" as="div">
            <h2 className="font-mono text-xs uppercase tracking-wider text-ink-2">What happens when you publish</h2>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
              {audience.mode === "class"
                ? <li>A topic opens in the {s.classes.find((c) => c.id === classId)?.name} Telegram group.</li>
                : <li>Nothing goes to the class group. Only the chosen students see it.</li>}
              <li>Each of the {count} {count === 1 ? "student" : "students"} gets a DM with the brief and buttons: On it / Stuck / Submit.</li>
              <li>Reminders follow the school ladder{s.policies[0] ? ` (policy v${s.policies[0].version})` : ""}, never in quiet hours.</li>
            </ul>
          </Card>
          {m.error && m.error.code !== "audience_changed" && <ProblemNotice compact problem={m.error} />}
          {pv.error && <ProblemNotice compact problem={pv.error} onRetry={() => void pv.refresh()} />}
          <Button className="w-full" tone="bus" loading={m.pending} disabled={!count || pv.loading}>{m.pending ? "Publishing…" : `Publish to ${plural(count, "student")}`}</Button>
        </div>
      </form>
    </>
  );
}

export function TeacherSubmission() {
  const { id } = useParams();
  const s = useStore();
  const w = s.workItems.find((x) => x.id === id);
  const [body, setBody] = useState("");
  const m = useMutation(write(remote.giveFeedback, actions.giveFeedback));
  const real = useAttempts(id ?? "", s.sync.at);
  const [pickedAttempt, setPickedAttempt] = useState<number | null>(null);
  if (!w) return <Empty title="Not found" />;
  const st = s.students.find((x) => x.id === w.studentId)!, a = s.assignments.find((x) => x.id === w.assignmentId)!;
  const allSubs = DEMO ? s.submissions : real.subs ?? [], allFb = DEMO ? s.feedback : real.feedback;
  const subs = allSubs.filter((x) => x.workItemId === w.id).sort((x, y) => y.attempt - x.attempt);
  const latest = subs[0];
  // The latest attempt by default; earlier ones on request. Feedback always answers the latest.
  const shown = subs.find((x) => x.attempt === pickedAttempt) ?? latest;
  const history = subs.flatMap((sub) => allFb.filter((f) => f.submissionId === sub.id).map((f) => ({ f, sub })));
  if (!DEMO && real.error) return <ProblemNotice problem={real.error} />;
  if (!DEMO && !real.subs) return <p aria-busy="true" className="text-ink-2">Loading the submission…</p>;
  return (
    <>
      <p className="mb-2"><Link to={`/teacher/work/${w?.assignmentId ?? ""}`} className="inline-flex items-center text-sm underline">← Back to the assignment</Link></p>
      <PageHeader kicker={`${a.subject} · ${a.title}`} title={st.name}><StatePill state={w.state} /></PageHeader>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.3fr_1fr]">
        <Card className="p-5">
          {!shown ? <Empty title="Nothing handed in yet" /> : (
            <>
              {subs.length > 1 && (
                <div role="tablist" aria-label="Attempts" className="mb-3 flex flex-wrap gap-1">
                  {[...subs].reverse().map((x) => <button key={x.id} type="button" role="tab" aria-selected={x === shown} onClick={() => setPickedAttempt(x.attempt)}
                    className={cx("min-h-11 rounded-md border-2 border-ink px-3 text-sm font-semibold", x === shown ? "bg-ink text-bus" : "bg-white hover:bg-bus-soft")}>Attempt {x.attempt}{x === latest ? " (latest)" : ""}</button>)}
                </div>
              )}
              <p className="font-mono text-xs uppercase tracking-wider text-ink-2">Attempt {shown.attempt} · {shown.kind} · {ago(shown.at)}{shown.at > a.dueAt && <span className="text-pen"> · late</span>}</p>
              {(shown.fileName || shown.fileKey) && <div className="mt-3 flex items-center gap-3 rounded-md border-2 border-ink bg-paper p-3"><span aria-hidden className="grid size-12 place-items-center rounded border-2 border-ink bg-white font-mono text-xs">{shown.kind === "photo" ? "IMG" : shown.kind === "voice" ? "AUD" : "PDF"}</span>{shown.fileKey ? <a className="font-semibold underline" href={`/api/files/${encodeURIComponent(shown.fileKey)}`}>Download the file</a> : <span className="font-semibold">{shown.fileName}</span>}</div>}
              {shown.kind === "voice" && shown.fileKey && <audio controls preload="none" src={`/api/files/${encodeURIComponent(shown.fileKey)}`} className="mt-3 w-full" aria-label={`Voice note, attempt ${shown.attempt}`} />}
              {shown.transcript && <div className="mt-3"><p className="text-sm font-semibold">Voice note, as I heard it</p><p className="mt-1 rounded-md bg-paper p-3 italic">{shown.transcript}</p></div>}
              {shown.text && <p className="mt-3 whitespace-pre-wrap leading-relaxed">{shown.text}</p>}
            </>
          )}
          {history.length > 0 && (
            <div className="mt-6 border-t-2 border-rule pt-4">
              <h2 className="font-extrabold">Earlier feedback</h2>
              <ul className="mt-2 space-y-2">{history.map(({ f, sub }) => <li key={f.id} className="text-sm"><Tag tone={f.decision === "complete" ? "go" : "pen"}>{f.decision}</Tag> <span className="text-ink-2">attempt {sub.attempt}, {ago(f.at)}:</span> {f.body}</li>)}</ul>
            </div>
          )}
        </Card>
        {latest && w.state === "submitted" ? (
          <Card className="h-fit p-5">
            <h2 className="text-lg font-extrabold">Your feedback</h2>
            <p className="text-sm text-ink-2">{st.name.split(" ")[0]} gets this in a Telegram DM. {st.linked ? "" : "They haven't linked Telegram, so it waits on the web."}</p>
            <Textarea className="mt-3" rows={5} value={body} onChange={(e) => setBody(e.target.value)} aria-label="Feedback" placeholder="What's good, and the one thing to fix" />
            <div className="mt-3 grid grid-cols-2 gap-2">
              <Button tone="ghost" loading={m.pending && m.pendingArgs?.[1] === "revision"} disabled={!body.trim() || m.pending} onClick={() => void m.run(latest.id, "revision", body)}>{m.pending && m.pendingArgs?.[1] === "revision" ? "Sending…" : "Ask for revision"}</Button>
              <Button tone="go" loading={m.pending && m.pendingArgs?.[1] === "complete"} disabled={m.pending} onClick={() => void m.run(latest.id, "complete", body || "Done. Well done.")}>{m.pending && m.pendingArgs?.[1] === "complete" ? "Marking complete…" : "Mark complete"}</Button>
            </div>
            {m.error && <div className="mt-3"><ProblemNotice compact problem={m.error} /></div>}
          </Card>
        ) : latest && <Card className="h-fit p-5" as="div"><p>{w.state === "completed" ? "Marked complete." : "Waiting for the next attempt."}</p></Card>}
      </div>
    </>
  );
}

/** The 07:30 DM, previewed in a drawer on the overview. */
function BriefingPreview() {
  const s = useStore(), me = meId(s);
  const t = s.teachers.find((x) => x.id === me);
  const slots = s.timetable.filter((x) => x.teacherId === me).sort((a, b) => a.start.localeCompare(b.start));
  const myAssignments = s.assignments.filter((a) => a.createdBy === me).map((a) => a.id);
  const blocked = s.workItems.filter((w) => w.state === "blocked" && myAssignments.includes(w.assignmentId));
  const toMark = s.workItems.filter((w) => w.state === "submitted" && myAssignments.includes(w.assignmentId)).length;
  const approvals = s.proposals.filter((p) => p.requestedBy === me && (p.state === "pending" || p.state === "needs_clarification"));
  const covers = Object.entries(s.coverApprovals).filter(([, tid]) => tid === me).map(([slotId]) => s.timetable.find((x) => x.id === slotId)!);
  const room = (id: string) => s.rooms.find((r) => r.id === id)?.name;
  const cls = (id?: string) => s.classes.find((c) => c.id === id)?.name;
  return (
    <>
      <p className="mb-3 text-sm text-ink-2">Arrives in your Telegram DM at 07:30.</p>
      <div className="grid grid-cols-1 gap-6">
        <div className="rounded-[28px] border-2 border-ink bg-[#d9e6c8] p-3 shadow-slip">
          <div className="rounded-xl border-2 border-ink bg-white p-4 text-[15px] leading-relaxed">
            <p className="font-mono text-[10px] uppercase tracking-wider text-ink-2">Hallpass · 07:30</p>
            <p className="mt-1">Good morning{t ? `, ${t.name}` : ""}. Here's {new Date().toLocaleDateString([], { weekday: "long" })}.</p>
            <p className="mt-3 font-bold">Your periods</p>
            <ul>{slots.map((x) => <li key={x.id} className="tabular-nums">{x.start} {cls(x.classId)} {x.subject}, {room(x.roomId)}</li>)}</ul>
            {covers.length > 0 && <><p className="mt-3 font-bold text-pen">Cover today</p><ul>{covers.map((x) => <li key={x.id}>{x.start} {cls(x.classId)} {x.subject}, {room(x.roomId)}</li>)}</ul></>}
            <p className="mt-3 font-bold">Stuck ({blocked.length})</p>
            <ul>{blocked.slice(0, 4).map((w) => <li key={w.id}>{s.students.find((x) => x.id === w.studentId)?.name.split(" ")[0]}: {w.blockedReason}</li>)}{blocked.length > 4 && <li>and {blocked.length - 4} more</li>}</ul>
            <p className="mt-3"><span className="font-bold">To mark:</span> {toMark} · <span className="font-bold">Waiting on you:</span> {approvals.length ? approvals.map((p) => p.documentName).join(", ") : "nothing"}</p>
            <div className="mt-3 grid grid-cols-2 gap-1.5 text-center text-sm font-semibold text-sky">
              <span className="rounded border border-sky/40 py-1.5">Open board</span><span className="rounded border border-sky/40 py-1.5">Answer questions</span>
            </div>
          </div>
        </div>
        <Card className="h-fit p-5" as="div">
          <h2 className="text-lg font-extrabold">Settings</h2>
          <p className="mt-1 text-sm text-ink-2">It arrives on your main chat account only on days something needs you.</p>
          {DEMO
            ? <p className="mt-2 text-sm text-ink-2">Briefing time and on/off controls are available on the live school server.</p>
            : <LinkButton to="/briefing" tone="bus" className="mt-3">Open Today at school &amp; settings</LinkButton>}
        </Card>
      </div>
    </>
  );
}

// ---------- navigation: Overview · Classes · Academic work · Inbox (plan section 3) ----------

const mine = (s: State) => { const ids = new Set(myClasses(s).map((c) => c.id)); return s.assignments.filter((a) => ids.has(a.classId) && a.state === "published"); };
const counts = (s: State, assignmentId: string) => {
  const w = s.workItems.filter((x) => x.assignmentId === assignmentId);
  return { total: w.length, toMark: w.filter((x) => x.state === "submitted").length, stuck: w.filter((x) => x.state === "blocked").length, done: w.filter((x) => x.state === "completed").length };
};


/** What a period needs from this teacher: open questions for its subject, attendance, and hand-ins to mark. */
function periodNeeds(s: State, classId: string | undefined, subject: string | undefined, date: string) {
  if (!classId) return { questions: 0, attendance: false, toMark: 0 };
  const subjectOf = (assignmentId: string | null) => s.assignments.find((a) => a.id === assignmentId)?.subject;
  const questions = s.doubts.filter((d) => d.classId === classId && (d.state === "open" || d.state === "acknowledged") && (!d.assignmentId || !subject || subjectOf(d.assignmentId) === subject)).length;
  const attendance = !s.attendance.some((r) => r.classId === classId && r.date === date);
  const work = new Set(s.assignments.filter((a) => a.classId === classId && (!subject || a.subject === subject)).map((a) => a.id));
  const toMark = s.workItems.filter((w) => w.state === "submitted" && work.has(w.assignmentId)).length;
  return { questions, attendance, toMark };
}

export function TeacherOverview() {
  const s = useStore(), me = meId(s);
  const [briefing, setBriefing] = useState(false);
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setClock(Date.now()), 60_000); return () => clearInterval(t); }, []);
  const minute = DEMO ? minuteOf(clock) : schoolMinute(s.school.timezone, new Date(clock));
  const date = DEMO ? s.attendance.reduce((d, r) => (r.date > d ? r.date : d), "") : schoolDate(s.school.timezone);
  const changes = useDayChanges(date);
  // Lessons this teacher has said yes to covering join their day, labelled as cover; ones not yet answered stay
  // in "What changed today" until they accept.
  type DaySlot = (typeof s.timetable)[number] & { cover?: { forTeacher: string | null; className: string | null; roomName: string | null } };
  const covering: DaySlot[] = (changes.day?.changes ?? []).filter((c) => c.kind === "covering" && c.accepted)
    .map((c) => ({ id: c.slotId, teacherId: me, roomId: "", weekday: 0, start: c.start, end: c.end, subject: c.subject ?? undefined, cover: { forTeacher: c.otherTeacher, className: c.className, roomName: c.roomName } }));
  const day = dayAround<DaySlot>([...s.timetable.filter((x) => x.teacherId === me), ...covering.filter((c) => !s.timetable.some((x) => x.id === c.id && x.teacherId === me))], minute);
  const list = mine(s);
  const workIds = new Set(list.map((a) => a.id));
  const cls = (slot: DaySlot) => slot.cover?.className ?? s.classes.find((c) => c.id === slot.classId)?.name;
  const room = (id?: string) => s.rooms.find((r) => r.id === id)?.name;
  const roomOf = (slot: DaySlot) => slot.cover?.roomName ?? changes.movedRoom(slot.id) ?? room(slot.roomId);
  const coverNote = (slot: DaySlot) => slot.cover ? `Cover${slot.cover.forTeacher ? ` for ${slot.cover.forTeacher}` : ""}` : null;
  const waiting = s.proposals.filter((p) => p.requestedBy === me && (p.state === "pending" || p.state === "needs_clarification"));
  // Oldest hand-in first: it has waited longest for feedback.
  const toMark = s.workItems.filter((w) => w.state === "submitted" && workIds.has(w.assignmentId)).sort((a, b) => a.lastActivityAt - b.lastActivityAt);
  const notTaken = myClasses(s).filter((c) => !s.attendance.some((r) => r.classId === c.id && r.date === date));

  /** One card: time, class, subject, room, and the one thing to do now. */
  const PeriodCard = ({ tag, slot }: { tag: "Now" | "Next"; slot?: typeof day.all[number] }) => {
    if (!slot) {
      const text = tag === "Now" ? (day.next ? `Free until ${day.next.start}.` : day.done ? "No more classes today." : "No classes on your timetable today.") : day.done || !day.all.length ? "Nothing else on your timetable today." : "That's your last class today.";
      return <Card className="p-5" as="div"><p className="font-mono text-xs uppercase tracking-wider text-ink-2">{tag}</p><p className="mt-2 text-lg font-semibold">{text}</p></Card>;
    }
    const n = periodNeeds(s, slot.classId, slot.subject, date);
    const action = tag === "Now" && n.attendance && slot.classId ? { to: `/teacher/classes/${slot.classId}`, label: "Take attendance" }
      : n.questions && slot.classId ? { to: "/teacher/inbox", label: `Answer ${plural(n.questions, "question")}` }
      : slot.classId ? { to: `/teacher/classes/${slot.classId}`, label: "Open class" } : null;
    return (
      <Card className={cx("p-5", tag === "Now" && "bg-bus-soft")} as="div">
        <p className="font-mono text-xs uppercase tracking-wider text-ink-2">{tag} · {slot.start}–{slot.end}</p>
        <p className="mt-1 text-2xl font-black">{cls(slot) ?? "Duty"} {slot.subject}</p>
        <p className="text-sm text-ink-2">{roomOf(slot) ?? "Room not set"}{coverNote(slot) && <> · <strong className="text-ink">{coverNote(slot)}</strong></>}</p>
        {action && <LinkButton to={action.to} tone={tag === "Now" ? "bus" : "ghost"} className="mt-3">{action.label}</LinkButton>}
      </Card>
    );
  };

  return (
    <>
      <PageHeader kicker={new Date(clock).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })} title={`Good to see you, ${s.me?.name ?? ""}`}>
        <Button tone="ghost" onClick={() => setBriefing(true)}>Morning briefing</Button>
        <LinkButton to="/teacher/work/new" tone="bus">New assignment</LinkButton>
      </PageHeader>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        <PeriodCard tag="Now" slot={day.now} />
        <PeriodCard tag="Next" slot={day.next} />
        <WhatChangedToday changes={changes} />
      </div>

      <Card className="mt-6 p-5">
        <h2 className="text-lg font-extrabold">Today</h2>
        {day.all.length === 0 ? <p className="mt-2 text-ink-2">No periods on your timetable today. Holidays and days without a timetable look like this.</p> : (
          <ol className="mt-3 divide-y divide-rule">
            {(() => { const shown = new Set<string>(); return day.all.map((x) => {
              const n = periodNeeds(s, x.classId, x.subject, date);
              const past = toMin(x.end) <= minute, current = x === day.now;
              // Say why once, on the class and subject's next period, not on every one.
              const key = `${x.classId}|${x.subject}`, first = !past && !shown.has(key);
              if (!past) shown.add(key);
              const why = [n.questions ? `${plural(n.questions, "question")} on ${x.subject ?? "this class"} still open` : "", n.toMark ? `${n.toMark} to mark` : "", n.attendance ? "attendance not taken today" : ""].filter(Boolean);
              return (
                <li key={x.id} aria-current={current ? "time" : undefined} className={cx("flex flex-wrap items-start justify-between gap-2 py-2.5", past && "text-ink-2")}>
                  <span className="tabular-nums">
                    <strong>{x.start}–{x.end}</strong> · {cls(x)} {x.subject}{coverNote(x) && <span className="ml-2"><Tag tone="sky">{coverNote(x)}</Tag></span>}{current && <span className="ml-2"><Tag tone="bus">now</Tag></span>}
                    {why.length > 0 && first && <span className="block text-sm text-ink-2">Why this is here: {why.join(", ")}.</span>}
                  </span>
                  <span className="text-sm text-ink-2">{roomOf(x)}</span>
                </li>
              );
            }); })()}
          </ol>
        )}
      </Card>

      <section className="mt-6 overflow-hidden rounded-xl border border-rule bg-white" aria-labelledby="review-next">
        <div className="flex items-center justify-between gap-3 border-b border-rule px-4 py-3">
          <h2 id="review-next" className="text-lg font-extrabold">Review next</h2>
          <Link to="/teacher/work" className="inline-flex min-h-11 items-center text-sm font-semibold underline">All work</Link>
        </div>
        {waiting.length + toMark.length + notTaken.length === 0 ? <p className="p-4 text-sm text-ink-2">Nothing waiting on you. Briefs to approve and work to mark show here.</p> : (
          <ul className="divide-y divide-rule">
            {waiting.slice(0, 2).map((p) => (
              <li key={p.id}><Link to={`/teacher/work/review/${p.id}`} className="block px-4 py-3 hover:bg-bus-soft">
                <p className="font-semibold">Approve the brief: {p.documentName}</p>
                <p className="text-sm text-ink-2">{p.questions.filter((q) => !q.answer).length ? `${plural(p.questions.filter((q) => !q.answer).length, "question")} before it can go out.` : "Ready for your approval."}</p>
              </Link></li>
            ))}
            {toMark.slice(0, 3).map((w) => {
              const a = list.find((x) => x.id === w.assignmentId)!, st = s.students.find((x) => x.id === w.studentId);
              return <li key={w.id}><Link to={`/teacher/work/submission/${w.id}`} className="block px-4 py-3 hover:bg-bus-soft">
                <p className="font-semibold">Give feedback: {st?.name ?? "Student"} <span className="text-sm font-normal text-ink-2">· {s.classes.find((c) => c.id === a.classId)?.name} · {a.subject}: {a.title}</span></p>
                <p className="text-sm text-ink-2">Handed in {ago(w.lastActivityAt)}.</p>
              </Link></li>;
            })}
            {notTaken.map((c) => (
              <li key={c.id}><Link to={`/teacher/classes/${c.id}`} className="block px-4 py-3 hover:bg-bus-soft">
                <p className="font-semibold">Take attendance for {c.name}</p><p className="text-sm text-ink-2">Not marked today.</p>
              </Link></li>
            ))}
            {toMark.length > 3 && <li className="px-4 py-3 text-sm"><Link className="underline" to="/teacher/work">{toMark.length - 3} more to mark</Link></li>}
          </ul>
        )}
      </section>
      <div className="mt-6"><LessonCompletion /></div>
      <Drawer open={briefing} onClose={() => setBriefing(false)} title="Morning briefing"><BriefingPreview /></Drawer>
    </>
  );
}

export function TeacherClasses() {
  const s = useStore();
  const classes = myClasses(s);
  return (
    <>
      <PageHeader title="Classes" />
      {classes.length === 0 ? <Empty title="No classes yet">An admin adds you to a class; it shows up here.</Empty> : (
        <ul className="grid gap-4 md:grid-cols-2">
          {classes.map((c) => {
            const live = s.assignments.filter((a) => a.classId === c.id && a.state === "published");
            const stuck = live.reduce((t, a) => t + counts(s, a.id).stuck, 0);
            return (
              <li key={c.id}>
                <Link to={`/teacher/classes/${c.id}`} className="block rounded-lg border-2 border-ink bg-white p-5 shadow-slip hover:bg-bus-soft">
                  <span className="block text-sm text-ink-2">{c.grade}</span>
                  <span className="block font-display text-3xl font-black">{c.name}</span>
                  <span className="mt-2 block text-sm">{plural(c.studentCount, "student")} · {live.length} live assignments{stuck ? <> · <span className="font-semibold text-pen">{stuck} stuck</span></> : ""}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

/** A class: its roster (attendance lands here next) and its work in progress. */
export function TeacherClass({ tab }: { tab: "roster" | "history" | "progress" | "groups" }) {
  const s = useStore();
  const { classId = "" } = useParams();
  const c = myClasses(s).find((x) => x.id === classId);
  if (!c) return <Empty title="Not one of your classes" />;
  const students = s.students.filter((x) => x.classId === classId);
  const live = s.assignments.filter((a) => a.classId === classId && a.state === "published").sort((a, b) => a.dueAt - b.dueAt);
  return (
    <>
      <p className="mb-2"><Link to="/teacher/classes" className="inline-flex items-center text-sm underline">← Classes</Link></p>
      <PageHeader kicker={c.grade} title={c.name} />
      <Tabs items={[[`/teacher/classes/${classId}`, "Roster and attendance"], [`/teacher/classes/${classId}/history`, "Attendance history"], [`/teacher/classes/${classId}/progress`, "Progress"], [`/teacher/classes/${classId}/groups`, "Groups"]]} />
      {tab === "history" ? <ClassAttendanceHistory classId={classId} />
        : tab === "groups" ? <ClassGroups classId={classId} students={students} />
        : tab === "roster" ? <ClassAttendance classId={classId} />
        : live.length === 0 ? <Empty title="No live assignments" /> : <AssignmentList s={s} list={live} />}
    </>
  );
}

/** Named groups for differentiated work. Private to staff; a change never alters work already assigned. */
function ClassGroups({ classId, students }: { classId: string; students: State["students"] }) {
  const grp = useGroups(classId);
  const [edit, setEdit] = useState<{ id?: string; name: string; studentIds: string[] } | null>(null);
  const m = useMutation(async (_k: string, g: { id?: string; name: string; studentIds: string[] }) => { await saveGroup(classId, g); await grp.reload(); });
  const names = new Map(students.map((x) => [x.id, x.name]));
  if (!grp.available) return <Empty title="Groups are being switched on for your school">Until then, pick students by name when you set work.</Empty>;
  if (grp.error) return <ProblemNotice problem={grp.error} onRetry={() => void grp.reload()} />;
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_1fr]">
      <div className="space-y-3">
        <p className="text-sm text-ink-2">Only staff see groups. Changing a group later doesn't add or remove work already set.</p>
        {grp.loading ? <p aria-busy="true" className="text-ink-2">Loading groups…</p>
          : grp.groups.length === 0 ? <Empty title="No groups yet">Make one for students who need extra help or extension work.</Empty>
          : (
            <ul className="space-y-3">
              {grp.groups.map((g) => (
                <li key={g.id}>
                  <Card className="p-4" as="div">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <h3 className="font-extrabold">{g.name}</h3>
                        <p className="text-sm text-ink-2">{g.studentIds.length} students · {g.inUse ? `used by ${g.inUse} live ${g.inUse === 1 ? "assignment" : "assignments"}` : "not used yet"}</p>
                      </div>
                      <Button tone="ghost" onClick={() => setEdit({ id: g.id, name: g.name, studentIds: g.studentIds })}>Edit</Button>
                    </div>
                    <p className="mt-2 text-sm">{g.studentIds.map((id) => names.get(id) ?? "Moved student").join(", ")}</p>
                  </Card>
                </li>
              ))}
            </ul>
          )}
        {!edit && <Button tone="bus" onClick={() => setEdit({ name: "", studentIds: [] })}>New group</Button>}
      </div>
      {edit && (
        <Card className="h-fit space-y-4 p-5">
          <h2 className="text-lg font-extrabold">{edit.id ? "Edit group" : "New group"}</h2>
          <Field label="Name"><Input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder="Needs extra help" maxLength={60} /></Field>
          <StudentChecklist students={students} selected={edit.studentIds} onChange={(studentIds) => setEdit({ ...edit, studentIds })} />
          {m.error && <ProblemNotice compact problem={m.error} />}
          <div className="flex gap-2">
            <Button tone="bus" loading={m.pending} disabled={!edit.name.trim() || edit.studentIds.length === 0} onClick={async () => { if (await m.run({ ...edit, name: edit.name.trim() })) setEdit(null); }}>{m.pending ? "Saving…" : "Save group"}</Button>
            <Button tone="ghost" onClick={() => setEdit(null)}>Cancel</Button>
          </div>
        </Card>
      )}
    </div>
  );
}

function AssignmentList({ s, list }: { s: State; list: State["assignments"] }) {
  return (
    <ul className="space-y-3">
      {list.map((a) => {
        const n = counts(s, a.id);
        return (
          <li key={a.id}>
            <Link to={`/teacher/work/${a.id}`} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border-2 border-ink bg-white p-4 shadow-slip-sm hover:bg-bus-soft">
              <span><span className="block text-sm text-ink-2">{s.classes.find((c) => c.id === a.classId)?.name} · {a.subject}</span><span className="block font-semibold">{a.title}</span><span className="text-sm text-ink-2">Due {fmtDue(a.dueAt)}</span></span>
              <span className="flex flex-wrap gap-2 text-sm">
                {n.stuck > 0 && <Tag tone="pen">{n.stuck} stuck</Tag>}
                {n.toMark > 0 && <Tag tone="bus">{n.toMark} to mark</Tag>}
                <Tag>{n.done}/{n.total} done</Tag>
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function WorkHeader() {
  const s = useStore();
  const briefs = s.proposals.filter((p) => p.requestedBy === meId(s) && (p.state === "pending" || p.state === "needs_clarification")).length;
  return (
    <>
      <PageHeader title="Academic work"><LinkButton to="/teacher/work/new" tone="bus">New assignment</LinkButton></PageHeader>
      <Tabs items={[["/teacher/work", "Assignments"], ["/teacher/work/briefs", "Briefs to review", briefs], ["/teacher/work/tests", "Tests"], ["/teacher/work/library", "Library"]]} />
    </>
  );
}

export function TeacherWork() {
  const s = useStore();
  const list = mine(s).sort((a, b) => a.dueAt - b.dueAt);
  return (
    <>
      <WorkHeader />
      {list.length === 0 ? <Empty title="Nothing published yet">Forward a brief to @hallpass_aibot, or create one here.</Empty> : <AssignmentList s={s} list={list} />}
    </>
  );
}

/** Students who said they're stuck, newest first. Doubts join this list when that API lands. */
export function TeacherInbox() {
  const s = useStore();
  const classIds = new Set(myClasses(s).map((c) => c.id));
  const workIds = new Set(mine(s).map((a) => a.id));
  const stuck = s.workItems.filter((w) => w.state === "blocked" && workIds.has(w.assignmentId)).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return (
    <>
      <PageHeader title="Inbox" />
      <TriageInbox doubts={s.doubts.filter((d) => classIds.has(d.classId))} classes={myClasses(s)} />
      <h2 className="mt-8 mb-3 text-xl font-black">Stuck on an assignment</h2>
      {stuck.length === 0 ? <Empty title="Nothing waiting">When a student says they're stuck, it lands here with what they're stuck on.</Empty> : (
        <ul className="space-y-3">
          {stuck.map((w) => {
            const st = s.students.find((x) => x.id === w.studentId), a = s.assignments.find((x) => x.id === w.assignmentId)!;
            return (
              <li key={w.id}>
                <Link to={`/teacher/work/${a.id}`} className="block rounded-lg border-2 border-ink bg-white p-4 shadow-slip-sm hover:bg-bus-soft">
                  <span className="flex flex-wrap items-baseline justify-between gap-2"><span className="font-semibold">{st?.name ?? "A student"}</span><span className="text-xs text-ink-2">{ago(w.lastActivityAt)}</span></span>
                  <span className="block text-sm text-ink-2">{s.classes.find((c) => c.id === a.classId)?.name} · {a.subject}: {a.title}</span>
                  {w.blockedReason && <span className="mt-1 block text-pen">“{w.blockedReason}”</span>}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
