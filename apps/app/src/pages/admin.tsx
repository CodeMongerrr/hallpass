import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { actions, useStore, type State } from "../lib/store";
import { ApiProblem, DEMO, api, mockRequest, mockWrite, newKey, useMutation } from "../lib/api";
import { auditEvent, MISSING, remote } from "../lib/remote";

import { SUBJECTS, dailyBudgetUsd, deadItems } from "../mocks/data";
import type { AuditEvent, DeadItem, Policy } from "../mocks/types";
import type { AuditEvent as ApiAuditEvent, TraceWhy } from "../../worker/api/types"; // GET /api/trace/:correlationId/why, admins only
import { ago, minuteOf, slotAt } from "../lib/tracker";
import { Avatar, Button, Card, Empty, Field, Input, NotYet, PageHeader, ProblemNotice, Skeleton, Tabs, Select, Stat, Tag, Textarea, cx, fmtDue } from "../ui/kit";
import { Tracker } from "./tracker";
import { AdminAttendance } from "./attendance";

// shortcut: other classes have no seeded work items, so their heat comes from this table. Real data replaces it.
const EXTRA_OVERDUE: Record<string, Partial<Record<string, number>>> = {
  c_7a: { Social: 3, English: 1 }, c_8a: { Maths: 2, Computer: 0 }, c_8b: { English: 11, Maths: 4, Hindi: 2 },
};

export function overdueBy(s: State) {
  const now = Date.now();
  const grid: Record<string, Record<string, number>> = {};
  for (const c of s.classes) grid[c.id] = Object.fromEntries(SUBJECTS.map((sub) => [sub, EXTRA_OVERDUE[c.id]?.[sub] ?? 0]));
  for (const w of s.workItems) {
    const a = s.assignments.find((x) => x.id === w.assignmentId)!;
    if (a.dueAt < now && w.state !== "submitted" && w.state !== "completed") grid[a.classId]![a.subject] = (grid[a.classId]![a.subject] ?? 0) + 1;
  }
  return grid;
}

function heat(n: number) {
  if (n === 0) return "bg-white text-ink-2";
  if (n <= 2) return "bg-bus-soft";
  if (n <= 5) return "bg-bus";
  if (n <= 9) return "bg-[#f08a4b] text-ink";
  return "bg-pen text-white";
}

function PauseSwitch() {
  const paused = useStore().school.agentPaused;
  const m = useMutation(mockWrite("POST /api/school/pause", actions.togglePause));
  return (
    <Card className={cx("flex items-center gap-4 p-3", paused && "bg-pen-soft")} as="div">
      <div>
        <p className="font-bold">{paused ? "Agent is paused" : "Agent is running"}</p>
        <p className="text-sm text-ink-2">{paused ? "Messages wait in the outbox." : "Replies, reminders and digests go out."}</p>
      </div>
      <button
        role="switch" aria-checked={!paused} aria-label="Agent running" disabled={m.pending} aria-busy={m.pending}
        onClick={() => { if (paused || confirm("Pause the agent for the whole school? Nothing will be sent until you resume.")) void m.run(); }}
        className={cx("relative h-11 w-20 shrink-0 rounded-full border-2 border-ink transition-colors", paused ? "bg-pen" : "bg-go")}
      >
        <span className={cx("absolute top-1 size-8 rounded-full border-2 border-ink bg-white transition-[left]", paused ? "left-1" : "left-[38px]")} />
      </button>
      {m.error && <p role="alert" className="max-w-48 text-sm text-pen">{m.error.title}</p>}
    </Card>
  );
}

function CostMeter({ s }: { s: State }) {
  const days = s.costDays, today = days[days.length - 1]!, max = Math.max(dailyBudgetUsd, ...days.map((d) => d.usd));
  const week = days.slice(-7).reduce((t, d) => t + d.usd, 0);
  return (
    <Card className="p-5">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-lg font-extrabold">Model cost</h2>
        <p className="text-sm text-ink-2">budget ${dailyBudgetUsd.toFixed(2)}/day</p>
      </div>
      <p className="mt-1"><span className="font-display text-3xl font-black tabular-nums">${today.usd.toFixed(2)}</span> <span className="text-ink-2">today, {today.runs} runs · ${week.toFixed(2)} this week</span></p>
      <div className="relative mt-4 flex h-24 items-end gap-1" role="img" aria-label={`Daily model cost for the last ${days.length} days, today $${today.usd.toFixed(2)}`}>
        <div className="absolute inset-x-0 border-t-2 border-dashed border-pen" style={{ bottom: `${(dailyBudgetUsd / max) * 100}%` }} />
        {days.map((d, i) => (
          <div key={d.day} title={`${d.day}: $${d.usd}`} className={cx("flex-1 rounded-t-sm border border-ink", d.usd > dailyBudgetUsd ? "bg-pen" : i === days.length - 1 ? "bg-ink" : "bg-bus")} style={{ height: `${(d.usd / max) * 100}%` }} />
        ))}
      </div>
      <p className="mt-2 text-xs text-ink-2">Red line: daily budget. Calls stop at the gateway's hard cap.</p>
    </Card>
  );
}

/** Turn a provider error into what an admin can act on; the raw text stays one click away. */
export function plainError(raw: string) {
  const r = raw.toLowerCase();
  if (r.includes("blocked by the user")) return "The person blocked the bot, so Telegram won't deliver to them. Ask them to unblock @hallpass_aibot, then retry.";
  if (r.includes("chat not found") || r.includes("unknown channel")) return "That chat is gone or the bot was removed from it. Re-link the student or group, then retry.";
  if (r.includes("kicked") || r.includes("not a member")) return "The bot was removed from that group. Add it back as admin, then retry.";
  if (r.includes("429") || r.includes("too many requests")) return "The platform asked us to slow down. A retry now usually works.";
  if (/\b5\d\d\b/.test(r) || r.includes("timeout") || r.includes("timed out")) return "The other service didn't answer. A retry usually works.";
  if (r.includes("401") || r.includes("unauthorized")) return "Our bot token was refused. Check the channel settings before retrying.";
  return "It couldn't be delivered.";
}

const deadKey = (d: DeadItem) => `${d.kind}/${d.id}`;

/** Dead letters from GET /ops/dead. Retry removes the row at once and puts it back if the call fails. */
function FailedDeliveries() {
  const syncAt = useStore().sync.at;
  const [items, setItems] = useState<DeadItem[] | null>(null);
  const [demo, setDemo] = useState(false);
  const [loadError, setLoadError] = useState<ApiProblem | null>(null);
  const [retryError, setRetryError] = useState<ApiProblem | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const keys = useRef(new Map<string, string>()); // one Idempotency-Key per row, kept across failed retries

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setItems((await api<{ items: DeadItem[] }>("/ops/dead")).items); setDemo(false);
    } catch (e) {
      // shortcut: the mock sign-in has no real admin session, so the endpoint refuses; show seeded rows marked as demo.
      if (DEMO) { setItems((cur) => cur ?? deadItems); setDemo(true); }
      else setLoadError(e instanceof ApiProblem ? e : new ApiProblem("Couldn't load failed deliveries.", 0, "internal"));
    }
  }, []);
  useEffect(() => { void load(); }, [load, syncAt]); // refetch whenever school data refetches (sign-in, reconnect)

  const retry = async (d: DeadItem) => {
    const k = deadKey(d);
    if (busy) return;
    const idemKey = keys.current.get(k) ?? newKey();
    keys.current.set(k, idemKey);
    setBusy(k); setRetryError(null);
    setItems((xs) => xs?.filter((x) => deadKey(x) !== k) ?? null);
    try {
      if (demo) await mockRequest(() => undefined);
      else await api(`/ops/dead/${d.kind}/${encodeURIComponent(d.id)}/retry`, { method: "POST", idemKey });
      keys.current.delete(k);
    } catch (e) {
      setItems((xs) => [d, ...(xs ?? []).filter((x) => deadKey(x) !== k)].sort((a, b) => b.at.localeCompare(a.at)));
      setRetryError(e instanceof ApiProblem ? e : new ApiProblem("Retry failed.", 0, "internal"));
    } finally { setBusy(null); }
  };

  const n = items?.length ?? 0;
  return (
    <Card className={cx("mt-6 p-5", n > 0 && "border-pen")}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-extrabold">Failed deliveries {items && <span className={cx("tabular-nums", n > 0 ? "text-pen" : "text-ink-2")}>{n}</span>} {demo && <Tag>demo data</Tag>}</h2>
        <p className="text-sm text-ink-2">These gave up after their retries. Fix the cause, then retry.</p>
      </div>
      {loadError && <div className="mt-3"><ProblemNotice compact problem={loadError} onRetry={() => void load()} /></div>}
      {retryError && <div className="mt-3"><ProblemNotice compact problem={{ ...retryError, title: `Retry didn't go through, so the message is back in the list. ${retryError.title}` }} /></div>}
      {items === null && !loadError && <p className="mt-2 text-ink-2" aria-busy="true">Loading…</p>}
      {items?.length === 0 && <p className="mt-2 text-ink-2">All messages delivered. Nothing is waiting on a retry.</p>}
      <ul className="mt-3 divide-y divide-rule">
        {items?.map((d) => (
          <li key={deadKey(d)} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="min-w-0 flex-1">
              <p className="font-semibold">{plainError(d.error)}</p>
              <details className="text-sm text-ink-2"><summary className="tight inline-flex min-h-11 cursor-pointer items-center">What the platform said</summary><code className="font-mono break-all">{d.error}</code></details>
              <p className="flex flex-wrap items-center gap-x-2 text-xs text-ink-2">
                <span>{d.kind === "outbox" ? "Outgoing message" : "Incoming message"} · {d.attempts} tries · {ago(Date.parse(d.at))}</span>
                <Link className="inline-flex min-h-11 items-center font-mono underline" to={`/admin/operations/audit/${d.correlationId}`}>{d.correlationId}</Link>
                <button type="button" className="min-h-11 px-1 underline" onClick={() => void navigator.clipboard?.writeText(d.correlationId)}>Copy id</button>
              </p>
            </div>
            <Button tone="ghost" disabled={busy !== null} aria-label={`Retry ${d.kind === "outbox" ? "outgoing" : "incoming"} message ${d.correlationId}`} onClick={() => void retry(d)}>Retry</Button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

// ---------- navigation: Overview · People · Academics · Operations · Settings (plan section 3) ----------
function PeopleHeader() {
  const conflicts = useStore().rosterImport.conflicts.filter((c) => !c.resolution).length;
  return <><PageHeader title="People" /><Tabs items={[["/admin/people", "Classes and invites"], ["/admin/people/roster", "Roster import", conflicts]]} /></>;
}
function OpsHeader() {
  return <><PageHeader title="Operations" /><Tabs items={[["/admin/operations", "Deliveries and cost"], ["/admin/operations/attendance", "Attendance"], ["/admin/operations/audit", "Audit"], ["/admin/operations/tracker", "Staff map"]]} /></>;
}
function SettingsHeader() {
  return <PageHeader title="Settings" />; // tabs come with a second settings page
}

export function AdminOperations() {
  const s = useStore();
  return (
    <>
      <OpsHeader />
      <FailedDeliveries />
      <div className="mt-6 max-w-xl">{DEMO ? <CostMeter s={s} /> : <NotYet what="The model cost meter" needs={MISSING.cost} />}</div>
    </>
  );
}
export function AdminOpsAttendance() { return <><OpsHeader /><AdminAttendance /></>; }
export function AdminOpsTracker() { return <><OpsHeader /><Tracker embedded /></>; }

/** Every live assignment in the school, worst first: where work is piling up. */
export function AdminAcademics() {
  const s = useStore();
  const now = Date.now();
  const rows = s.assignments.filter((a) => a.state === "published").map((a) => {
    const w = s.workItems.filter((x) => x.assignmentId === a.id);
    return { a, total: w.length, stuck: w.filter((x) => x.state === "blocked").length, toMark: w.filter((x) => x.state === "submitted").length,
      overdue: a.dueAt < now ? w.filter((x) => x.state !== "submitted" && x.state !== "completed").length : 0 };
  }).sort((x, y) => y.overdue + y.stuck - (x.overdue + x.stuck) || x.a.dueAt - y.a.dueAt);
  return (
    <>
      <PageHeader title="Academics" />
      {rows.length === 0 ? <Empty title="No live assignments yet" /> : (
        <div className="overflow-x-auto rounded-lg border-2 border-ink bg-white">
          <table className="w-full text-left text-sm">
            <thead className="border-b-2 border-ink bg-paper"><tr>{["Class", "Assignment", "Due", "Overdue", "Stuck", "To mark"].map((h) => <th key={h} scope="col" className="px-3 py-2 font-semibold">{h}</th>)}</tr></thead>
            <tbody className="divide-y divide-rule">
              {rows.map(({ a, overdue, stuck, toMark, total }) => (
                <tr key={a.id}>
                  <td className="px-3 py-2 font-display font-extrabold">{s.classes.find((c) => c.id === a.classId)?.name}</td>
                  <td className="px-3 py-2"><span className="block text-ink-2">{a.subject}</span>{a.title} <span className="text-ink-2">· {total} students</span></td>
                  <td className="px-3 py-2 whitespace-nowrap">{fmtDue(a.dueAt)}</td>
                  <td className={cx("px-3 py-2 tabular-nums", overdue > 0 && "font-bold text-pen")}>{overdue}</td>
                  <td className={cx("px-3 py-2 tabular-nums", stuck > 0 && "font-bold text-pen")}>{stuck}</td>
                  <td className="px-3 py-2 tabular-nums">{toMark}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

export function AdminPulse() {
  const s = useStore();
  const grid = useMemo(() => overdueBy(s), [s]);
  const totalOverdue = Object.values(grid).reduce((t, r) => t + Object.values(r).reduce((a, b) => a + b, 0), 0);
  const blocked = s.workItems.filter((w) => w.state === "blocked");
  const waiting = s.proposals.filter((p) => p.state === "pending" || p.state === "needs_clarification");
  // Real mode reads today's cover requests; demo derives them from seeded leave check-ins.
  const onLeave = DEMO ? s.checkins.filter((c) => c.status === "on_leave") : [...new Set(s.coverRequests.map((r) => r.absentTeacherId))].map((teacherId) => ({ teacherId }));
  const coverOpen = DEMO ? s.timetable.filter((t) => onLeave.some((c) => c.teacherId === t.teacherId) && !s.coverApprovals[t.id]).length : s.coverRequests.filter((r) => !r.coverTeacherId).length;
  const nowMin = minuteOf(Date.now());
  const loads = s.teachers.map((t) => ({
    t, periods: s.timetable.filter((x) => x.teacherId === t.id).length,
    toReview: s.workItems.filter((w) => w.state === "submitted" && s.assignments.find((a) => a.id === w.assignmentId)?.createdBy === t.id).length,
    busyNow: !!slotAt(s.timetable, t.id, nowMin),
  })).sort((a, b) => b.periods + b.t.coverThisWeek - (a.periods + a.t.coverThisWeek));
  const maxLoad = Math.max(...loads.map((l) => l.periods + l.t.coverThisWeek));
  const worst = s.classes.flatMap((c) => SUBJECTS.map((sub) => ({ c, sub, n: grid[c.id]![sub]! }))).sort((x, y) => y.n - x.n)[0];
  const usedSubjects = SUBJECTS.filter((sub) => s.classes.some((c) => grid[c.id]![sub]! > 0) || s.assignments.some((a) => a.subject === sub));

  return (
    <>
      <PageHeader kicker={new Date().toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })} title="Overview">{DEMO && <PauseSwitch />}</PageHeader>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Overdue pieces of work" value={totalOverdue} alert={totalOverdue > 10} hint="across all classes" />
        <Stat label="Students stuck" value={blocked.length} alert={blocked.length > 0} hint="teacher already told" />
        <Stat label="Waiting on a person" value={waiting.length + coverOpen} alert={waiting.length + coverOpen > 0} hint={`${waiting.length} parse, ${coverOpen} cover`} />
        <Stat label="Teachers away" value={onLeave.length} hint={onLeave.map((c) => s.teachers.find((t) => t.id === c.teacherId)?.name).join(", ") || "everyone in"} />
      </div>

      <div className="mt-6 grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-baseline justify-between gap-2 p-5 pb-3">
            <h2 className="text-lg font-extrabold">Overdue by class and subject</h2>
            <p className="flex items-center gap-1 text-xs text-ink-2" aria-hidden>
              0 {[0, 1, 4, 7, 12].map((n) => <span key={n} className={cx("inline-block size-4 border border-ink", heat(n))} />)} 10+
            </p>
          </div>
          <div className="relative overflow-x-auto px-5 pb-5">
            <table className="w-full border-separate border-spacing-1 text-center">
              <thead><tr><th className="text-left text-sm font-semibold" scope="col">Class</th>{usedSubjects.map((sub) => <th key={sub} scope="col" className="text-xs font-semibold">{sub}</th>)}</tr></thead>
              <tbody>
                {s.classes.map((c) => (
                  <tr key={c.id}>
                    <th scope="row" className="pr-2 text-left font-display font-extrabold">{c.name}</th>
                    {usedSubjects.map((sub) => {
                      const n = grid[c.id]![sub]!;
                      return <td key={sub} className={cx("h-12 min-w-12 rounded border border-ink font-display text-lg font-bold tabular-nums", heat(n))}>{n || <span className="sr-only">0</span>}</td>;
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            {worst && worst.n > 0 && (
              <p className="mt-3 text-sm text-ink-2">
                <span className="pen-mark font-semibold text-ink">{worst.c.name} {worst.sub}</span> is the worst spot with {worst.n} overdue.
                {worst.c.telegramLinked === false ? " The class isn't linked to Telegram yet, so reminders can't reach anyone there." : worst.c.linkedCount < worst.c.studentCount ? ` ${worst.c.studentCount - worst.c.linkedCount} students there haven't linked Telegram, so reminders can't reach them.` : ""}
              </p>
            )}
          </div>
        </Card>

        <Card className="p-5">
          <h2 className="text-lg font-extrabold">Waiting on a person</h2>
          {waiting.length === 0 && coverOpen === 0 && !s.rosterImport.conflicts.some((c) => !c.resolution) && <p className="mt-2 text-ink-2">Nothing is waiting on a person right now.</p>}
          <ul className="mt-3 divide-y divide-rule">
            {waiting.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 py-3">
                <div><p className="font-semibold">{p.documentName}</p><p className="text-sm text-ink-2">{s.teachers.find((t) => t.id === p.requestedBy)?.name} · {p.questions.filter((q) => !q.answer).length} questions open · {ago(p.createdAt)}</p></div>
                <Tag tone="pen">Teacher</Tag>
              </li>
            ))}
            {coverOpen > 0 && (
              <li className="flex items-center justify-between gap-3 py-3">
                <div><p className="font-semibold">Cover for {onLeave.map((c) => s.teachers.find((t) => t.id === c.teacherId)?.name).join(", ")}</p><p className="text-sm text-ink-2">{coverOpen} periods today without cover</p></div>
                <Link to="/admin/operations/tracker#cover" className="inline-flex items-center rounded-md border-2 border-ink bg-pen px-3 font-semibold text-white">Plan cover</Link>
              </li>
            )}
            {s.rosterImport.conflicts.some((c) => !c.resolution) && (
              <li className="flex items-center justify-between gap-3 py-3">
                <div><p className="font-semibold">Roster import: {s.rosterImport.fileName}</p><p className="text-sm text-ink-2">{s.rosterImport.conflicts.filter((c) => !c.resolution).length} possible duplicates</p></div>
                <Link to="/admin/people/roster" className="inline-flex items-center rounded-md border-2 border-ink bg-white px-3 font-semibold">Review</Link>
              </li>
            )}
          </ul>
        </Card>
      </div>

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-2 xl:grid-cols-3">
        <Card className="p-5">
          <h2 className="text-lg font-extrabold">Who's stuck</h2>
          {blocked.length === 0 ? <Empty title="Nobody is stuck" /> : (
            <ul className="mt-3 space-y-3">
              {blocked.slice(0, 6).map((w) => {
                const st = s.students.find((x) => x.id === w.studentId)!, a = s.assignments.find((x) => x.id === w.assignmentId)!;
                return (
                  <li key={w.id} className="border-l-4 border-pen pl-3">
                    <p className="font-semibold">{st.name} <span className="font-normal text-ink-2">· {a.subject}, {s.classes.find((c) => c.id === a.classId)?.name}</span></p>
                    <p className="text-sm">“{w.blockedReason}”</p>
                    <p className="text-xs text-ink-2">{ago(w.lastActivityAt)}</p>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
        <Card className="p-5">
          <h2 className="text-lg font-extrabold">Teacher load today</h2>
          <ul className="mt-3 space-y-2">
            {loads.map(({ t, periods, toReview, busyNow }) => (
              <li key={t.id} className="grid grid-cols-[1fr_auto] items-center gap-x-3 text-sm">
                <span className="truncate font-semibold">{t.name} {busyNow && <span className="text-xs font-normal text-ink-2">· teaching now</span>}</span>
                <span className="text-xs text-ink-2 tabular-nums">{periods} periods · {t.coverThisWeek} cover · {toReview} to mark</span>
                <span className="col-span-2 mt-1 flex h-2.5 overflow-hidden rounded-full border border-ink bg-white" aria-hidden>
                  <span className="bg-ink" style={{ width: `${(periods / maxLoad) * 100}%` }} />
                  <span className="bg-pen" style={{ width: `${(t.coverThisWeek / maxLoad) * 100}%` }} />
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-ink-2"><span className="inline-block size-2 bg-ink" /> periods <span className="ml-2 inline-block size-2 bg-pen" /> cover this week</p>
        </Card>
        <Link to="/admin/operations" className="block rounded-lg border-2 border-ink bg-white p-5 shadow-slip hover:bg-bus-soft"><span className="block text-lg font-extrabold">Operations</span><span className="text-ink-2">Failed deliveries, model cost, audit and the staff map.</span></Link>
      </div>
    </>
  );
}

export function AdminClasses() {
  const s = useStore();
  const [invite, setInvite] = useState<{ who: string; role: string; code: string; link: string | null } | null>(null);
  const [pick, setPick] = useState<Record<string, string>>({}); // classId -> studentId
  // The API invites one person: a teacher (optionally for a class), or a student or parent for one student.
  const m = useMutation(DEMO
    ? mockWrite("demo", (who: string, role: "teacher" | "student" | "guardian", classId: string, _studentId?: string) => { const code = actions.createInvite(classId, role); setInvite({ who, role, code, link: `https://t.me/hallpass_aibot?start=${code}` }); })
    : async (idemKey: string, who: string, role: "teacher" | "student" | "guardian", classId: string, studentId?: string) => {
        const r = await remote.invite(idemKey, role === "teacher" ? { role, classId } : { role, studentId: studentId! });
        setInvite({ who, role, code: r.code, link: r.telegramLink });
      });
  return (
    <>
      <PeopleHeader />
      {m.error && <div className="mb-6"><ProblemNotice compact problem={m.error} /></div>}
      {invite && (
        <Card className="mb-6 bg-bus-soft p-5" as="div">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="font-mono text-xs uppercase tracking-wider text-ink-2">New {invite.role === "guardian" ? "parent" : invite.role} invite · {invite.who} · expires in 72 h · works once</p>
              <p className="mt-1 font-mono text-3xl font-semibold tracking-widest">{invite.code}</p>
              {invite.link && <p className="mt-2 text-sm">Link: <code className="break-all">{invite.link}</code></p>}
              <p className="mt-1 text-xs text-ink-2">We only keep a hash of this code. Copy it now; it won't be shown again.</p>
            </div>
            <div className="flex gap-2">
              <Button tone="ghost" onClick={() => void navigator.clipboard?.writeText(invite.link ?? invite.code)}>{invite.link ? "Copy link" : "Copy code"}</Button>
              <Button tone="ghost" onClick={() => setInvite(null)}>Done</Button>
            </div>
          </div>
        </Card>
      )}
      {s.classes.length === 0 && <Empty title="No classes yet">Import a roster or add a class to get join codes for Telegram groups.</Empty>}
      <div className="grid gap-4 md:grid-cols-2">
        {s.classes.map((c) => {
          const pct = c.studentCount ? Math.round((c.linkedCount / c.studentCount) * 100) : 0;
          const roster = s.students.filter((x) => x.classId === c.id);
          const sid = pick[c.id] ?? roster[0]?.id;
          const st = roster.find((x) => x.id === sid);
          return (
            <Card key={c.id} className="p-5" as="article">
              <div className="flex items-start justify-between gap-3">
                <div><p className="text-sm text-ink-2">{c.grade}</p><h2 className="text-3xl font-black">{c.name}</h2></div>
                {c.telegramLinked === undefined ? null : c.telegramLinked ? <Tag tone="go">Telegram group linked</Tag> : <Tag tone="pen">No Telegram group</Tag>}
              </div>
              {c.joinCode && <p className="mt-3 text-sm">Join code for the group: <code className="rounded bg-paper px-1.5 py-0.5 font-mono font-semibold">/link {c.joinCode}</code></p>}
              <div className="mt-3">
                <div className="flex justify-between text-sm"><span>{c.linkedCount} of {c.studentCount} students reachable</span><span className="font-semibold tabular-nums">{pct}%</span></div>
                <div className="mt-1 h-3 overflow-hidden rounded-full border-2 border-ink bg-white"><div className={cx("h-full", pct < 50 ? "bg-pen" : "bg-go")} style={{ width: `${pct}%` }} /></div>
              </div>
              <p className="mt-3 flex -space-x-2">{c.teacherIds.map((id) => { const t = s.teachers.find((x) => x.id === id); return t && <span key={id} title={t.name}><Avatar initials={t.initials} className="size-8 text-xs" /></span>; })}</p>
              {roster.length > 0 && (
                <div className="mt-4 flex flex-wrap items-end gap-2">
                  <Field label="Student"><Select value={sid} onChange={(e) => setPick({ ...pick, [c.id]: e.target.value })}>{roster.map((x) => <option key={x.id} value={x.id}>{x.name}{x.linked ? "" : " (not linked)"}</option>)}</Select></Field>
                  <Button tone="bus" disabled={m.pending || !st} onClick={() => void m.run(st!.name, "student", c.id, sid)}>Invite student</Button>
                  <Button tone="ghost" disabled={m.pending || !st} onClick={() => void m.run(`parent of ${st!.name}`, "guardian", c.id, sid)}>Invite parent</Button>
                </div>
              )}
              <Button tone="ghost" className="mt-2" disabled={m.pending} onClick={() => void m.run(`teacher for ${c.name}`, "teacher", c.id)}>Invite a teacher</Button>
            </Card>
          );
        })}
      </div>
    </>
  );
}

export function AdminRoster() {
  if (!DEMO) return <><PeopleHeader /><NotYet what="Roster import with duplicate review" needs={MISSING.roster} /></>;
  return <RosterReview />;
}
function RosterReview() {
  const s = useStore(), ri = s.rosterImport;
  const [done, setDone] = useState(false);
  const m = useMutation(mockWrite("POST /api/classes/:id/roster/commit", () => setDone(true)));
  const open = ri.conflicts.filter((c) => !c.resolution).length;
  const keys = ["name", "className", "guardianName", "guardianPhone"] as const;
  const labels = { name: "Name", className: "Class", guardianName: "Guardian", guardianPhone: "Guardian phone" };
  if (done) return (
    <>
      <PeopleHeader />
      <PageHeader level={2} title="Roster imported" />
      <Card className="p-6"><p className="text-lg">{ri.clean + ri.conflicts.filter((c) => c.resolution === "new").length} students added, {ri.conflicts.filter((c) => c.resolution === "merge").length} merged into existing records. Invite codes are ready on the classes page.</p><Link className="mt-4 inline-flex items-center underline" to="/admin/people">Go to classes</Link></Card>
    </>
  );
  return (
    <>
      <PeopleHeader />
      <PageHeader level={2} kicker={`Import · ${ri.fileName}`} title="Check possible duplicates">
        <Button disabled={open > 0 || m.pending} onClick={() => void m.run()}>{open > 0 ? `${open} left to decide` : m.pending ? "Importing…" : `Import ${ri.total} rows`}</Button>
      </PageHeader>
      {m.error && <div className="mb-4"><ProblemNotice compact problem={m.error} /></div>}
      <p className="mb-6 max-w-2xl text-ink-2"><strong className="text-ink">{ri.clean} rows are ready.</strong> {ri.conflicts.length} look like someone already on the roster. Nothing is saved until you decide each one.</p>
      <ol className="space-y-4">
        {ri.conflicts.map((c, i) => (
          <Card key={c.id} as="li" className={cx("p-5", c.resolution && "opacity-70")}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-extrabold">{i + 1}. {c.reason}</h2>
              {c.resolution && <Tag tone="go">{c.resolution === "merge" ? "Merging" : "Adding as new"}</Tag>}
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {(["incoming", "existing"] as const).map((side) => (
                <div key={side} className={cx("rounded-md border-2 p-3", side === "incoming" ? "border-ink bg-bus-soft" : "border-rule bg-paper")}>
                  <p className="font-mono text-xs uppercase tracking-wider text-ink-2">{side === "incoming" ? "In the file" : "Already on the roster"}</p>
                  <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                    {keys.map((k) => {
                      const differs = c.incoming[k] !== c.existing[k];
                      return [<dt key={k + "t"} className="text-ink-2">{labels[k]}</dt>, <dd key={k + "d"} className={cx("font-semibold", differs && "pen-mark")}>{c[side][k] || <em className="font-normal text-ink-2">blank</em>}{differs && <span className="sr-only"> (differs)</span>}</dd>];
                    })}
                  </dl>
                </div>
              ))}
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button tone={c.resolution === "merge" ? "ink" : "ghost"} aria-pressed={c.resolution === "merge"} onClick={() => actions.resolveConflict(c.id, "merge")}>Same student, merge</Button>
              <Button tone={c.resolution === "new" ? "ink" : "ghost"} aria-pressed={c.resolution === "new"} onClick={() => actions.resolveConflict(c.id, "new")}>Different student, add</Button>
            </div>
          </Card>
        ))}
      </ol>
    </>
  );
}

const policyDiff = (a: Policy, b: Policy) => {
  const out: string[] = [];
  if (a.quietStart !== b.quietStart || a.quietEnd !== b.quietEnd) out.push(`Quiet hours ${b.quietStart}–${b.quietEnd} → ${a.quietStart}–${a.quietEnd}`);
  if (JSON.stringify(a.ladder) !== JSON.stringify(b.ladder)) out.push(`Reminder ladder: ${b.ladder.length} → ${a.ladder.length} steps`);
  for (const k of Object.keys(a.approvals) as (keyof Policy["approvals"])[]) if (a.approvals[k] !== b.approvals[k]) out.push(`Approval for ${k}: ${b.approvals[k] ? "on" : "off"} → ${a.approvals[k] ? "on" : "off"}`);
  if (a.guardianGrades !== b.guardianGrades) out.push(`Parents see grades: ${a.guardianGrades ? "yes" : "no"}`);
  return out;
};

export function AdminPolicy() {
  if (!DEMO) return <><SettingsHeader /><NotYet what="The policy editor" needs={MISSING.policy} /></>;
  return <PolicyEditor />;
}
function PolicyEditor() {
  const s = useStore(), current = s.policies[0]!;
  const [viewing, setViewing] = useState(current.version);
  const [draft, setDraft] = useState<Policy>(current);
  const [note, setNote] = useState("");
  const m = useMutation(mockWrite("POST /api/policies", actions.savePolicy));
  const shown = s.policies.find((p) => p.version === viewing)!;
  const editing = viewing === current.version;
  const p = editing ? draft : shown;
  const changes = policyDiff(draft, current);
  const upd = (patch: Partial<Policy>) => setDraft({ ...draft, ...patch });
  const approvalsLabels: Record<keyof Policy["approvals"], string> = { documentParse: "Assignments read from a document", bulkMessage: "Messages to a whole class", guardianEscalation: "Escalations to parents", coverPlan: "Cover plans" };

  return (
    <>
      <SettingsHeader />
      <PageHeader level={2} kicker={`Version ${current.version} is live`} title="Policy" />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[240px_minmax(0,1fr)]">
        <Card className="h-fit p-3" as="div">
          <h2 className="px-2 pt-1 font-mono text-xs uppercase tracking-wider text-ink-2">Versions</h2>
          <ul className="mt-2 space-y-1">
            {s.policies.map((v) => (
              <li key={v.version}>
                <button onClick={() => { setViewing(v.version); }} aria-current={viewing === v.version} className={cx("w-full rounded-md px-3 py-2 text-left", viewing === v.version ? "bg-ink text-paper" : "hover:bg-bus-soft")}>
                  <span className="font-bold">v{v.version}</span> {v.version === current.version && <span className="text-xs">(live)</span>}
                  <span className="block text-xs opacity-80">{v.note}</span>
                  <span className="block text-xs opacity-60">{v.createdBy.split(" ").slice(-2).join(" ")} · {ago(v.createdAt)}</span>
                </button>
              </li>
            ))}
          </ul>
          <p className="mt-2 px-2 text-xs text-ink-2">Every reminder records the version it used, so old decisions stay explainable.</p>
        </Card>

        <Card className="p-5">
          {!editing && (
            <div className="mb-4 rounded-md border-2 border-ink bg-bus-soft p-3 text-sm">
              Viewing v{shown.version} (read only). Differences from live: {policyDiff(current, shown).join("; ") || "none"}.
              <button className="ml-2 underline" onClick={() => setViewing(current.version)}>Back to live</button>
            </div>
          )}
          <fieldset disabled={!editing} className="space-y-6">
            <section>
              <h2 className="text-lg font-extrabold">Quiet hours</h2>
              <p className="text-sm text-ink-2">Nothing goes to students or parents in this window; reminders wait until it ends.</p>
              <div className="mt-3 grid max-w-sm grid-cols-2 gap-3">
                <Field label="From"><Input type="time" value={p.quietStart} onChange={(e) => upd({ quietStart: e.target.value })} /></Field>
                <Field label="Until"><Input type="time" value={p.quietEnd} onChange={(e) => upd({ quietEnd: e.target.value })} /></Field>
              </div>
            </section>
            <section>
              <h2 className="text-lg font-extrabold">Reminder ladder</h2>
              <p className="text-sm text-ink-2">Relative to the due time. Students marked stuck or handed in are skipped.</p>
              <ol className="mt-3 space-y-2">
                {p.ladder.map((step, i) => (
                  <li key={i} className="grid grid-cols-[2rem_1fr_1fr_auto] items-center gap-2 sm:grid-cols-[2rem_8rem_1fr_1fr_auto]">
                    <span className="font-display text-xl font-black text-ink-2">{i + 1}</span>
                    <Input aria-label={`Step ${i + 1} when`} value={step.after} onChange={(e) => upd({ ladder: p.ladder.map((x, j) => (j === i ? { ...x, after: e.target.value } : x)) })} className="font-mono" />
                    <Select aria-label={`Step ${i + 1} who`} value={step.to} onChange={(e) => upd({ ladder: p.ladder.map((x, j) => (j === i ? { ...x, to: e.target.value as typeof x.to } : x)) })}>
                      <option value="student">Student</option><option value="teacher">Teacher</option><option value="guardian">Parent</option>
                    </Select>
                    <Select aria-label={`Step ${i + 1} channel`} className="hidden sm:block" value={step.channel} onChange={(e) => upd({ ladder: p.ladder.map((x, j) => (j === i ? { ...x, channel: e.target.value as typeof x.channel } : x)) })}>
                      <option value="telegram_dm">Telegram DM</option><option value="telegram_group">Class group (no names)</option>
                    </Select>
                    <Button tone="ghost" className="px-3" aria-label={`Remove step ${i + 1}`} onClick={() => upd({ ladder: p.ladder.filter((_, j) => j !== i) })}>✕</Button>
                  </li>
                ))}
              </ol>
              {editing && <Button tone="ghost" className="mt-2" onClick={() => upd({ ladder: [...p.ladder, { after: "T+72h", to: "teacher", channel: "telegram_dm" }] })}>Add step</Button>}
            </section>
            <section>
              <h2 className="text-lg font-extrabold">Needs a person's approval</h2>
              <ul className="mt-2 space-y-1">
                {(Object.keys(approvalsLabels) as (keyof Policy["approvals"])[]).map((k) => (
                  <li key={k}><label className="flex items-center gap-3"><input type="checkbox" className="size-5 accent-ink" checked={p.approvals[k]} onChange={(e) => upd({ approvals: { ...p.approvals, [k]: e.target.checked } })} />{approvalsLabels[k]}</label></li>
                ))}
                <li><label className="flex items-center gap-3"><input type="checkbox" className="size-5 accent-ink" checked={p.guardianGrades} onChange={(e) => upd({ guardianGrades: e.target.checked })} />Parents can see marks in their digest</label></li>
              </ul>
            </section>
          </fieldset>
          {editing && (
            <form className="mt-6 border-t-2 border-ink pt-4" onSubmit={async (e) => { e.preventDefault(); if (await m.run({ ...draft, note })) setNote(""); }}>
              <p className="text-sm font-semibold">{changes.length ? `Changes: ${changes.join("; ")}` : "No changes yet."}</p>
              <div className="mt-3 flex flex-wrap items-end gap-3">
                <div className="min-w-60 flex-1"><Field label="What changed and why"><Textarea rows={1} required value={note} onChange={(e) => setNote(e.target.value)} placeholder="Shorter quiet hours after exams" /></Field></div>
                <Button disabled={!changes.length || !note.trim() || m.pending}>{m.pending ? "Publishing…" : `Publish v${current.version + 1}`}</Button>
              </div>
              {m.error && <div className="mt-3"><ProblemNotice compact problem={m.error} /></div>}
            </form>
          )}
        </Card>
      </div>
    </>
  );
}

const outcomeTone = { ok: "go", denied: "pen", failed: "pen", skipped: "plain" } as const;
const actorIcon = { user: "●", agent: "◆", system: "■" };

export function groupByCorrelation(events: AuditEvent[]) {
  const m = new Map<string, AuditEvent[]>();
  for (const e of [...events].sort((a, b) => a.at - b.at)) {
    const list = m.get(e.correlationId);
    if (list) list.push(e);
    else m.set(e.correlationId, [e]);
  }
  return [...m.entries()].sort((a, b) => b[1][0]!.at - a[1][0]!.at);
}

const outcome = {
  ok: { label: "Completed", tone: "go" },
  denied: { label: "Denied", tone: "pen" },
  failed: { label: "Failed", tone: "pen" },
  skipped: { label: "Skipped", tone: "plain" },
} as const;
const actionLabels: Record<string, string> = {
  "school.register": "School registered", "roster.import": "Roster imported", "policy.published": "Reminder policy published",
  "progress.view": "Work accessed", "class.create": "Class created", "attendance.save": "Attendance saved",
  "invite.create": "Invite created", "invite.redeem": "Invite accepted", "assignment.create": "Assignment created",
  "work.report": "Progress reported", "work.submit": "Work submitted", "feedback.send": "Feedback sent",
};
const reasons: Record<string, string> = {
  role_lacks_action: "This role does not have permission to do that.",
  not_your_class: "The user is not assigned to this class.",
  not_your_child: "The student is not linked to this guardian.",
  not_self: "The item belongs to another user.",
  not_found: "The requested item was not available.",
  guardian_limited_view: "Guardians have access to the high-level work status.",
  not_visible: "The user does not have access to the requested item.",
  cross_school: "The item belongs to a different school.",
};

const readableAction = (action: string) => actionLabels[action] ?? action.replace(/[._]+/g, " ").replace(/^\w/, (first) => first.toUpperCase());
const timestamp = (at: number, timezone: string) =>
  new Intl.DateTimeFormat(undefined, { timeZone: timezone, dateStyle: "medium", timeStyle: "short" }).format(at);
const important = (events: AuditEvent[]) => events.find((event) => event.outcome === "denied" || event.outcome === "failed") ?? events[0]!;
function explanation(event: AuditEvent): string | undefined {
  if (!event.detail) return;
  try {
    const detail = JSON.parse(event.detail) as Record<string, unknown>;
    if (typeof detail.reason === "string") return reasons[detail.reason] ?? readableAction(detail.reason);
    if (typeof detail.version === "number") return `Version ${detail.version}`;
    if (typeof detail.created === "number") return `${detail.created} added, ${detail.merged ?? 0} merged, ${detail.skipped ?? 0} skipped.`;
  } catch {
    return event.detail;
  }
}

export function AdminAudit() {
  const { audit: demoAudit, school, sync } = useStore();
  const [filter, setFilter] = useState(false);
  const [query, setQuery] = useState("");
  const [events, setEvents] = useState<AuditEvent[]>();
  const [error, setError] = useState<ApiProblem>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (DEMO) return;
    let active = true;
    api<ApiAuditEvent[]>("/api/audit?limit=200").then(
      (latest) => { if (active) { setEvents(latest.map(auditEvent)); setError(undefined); } },
      (failure) => { if (active) setError(failure instanceof ApiProblem ? failure : new ApiProblem("Couldn't load the audit log.", 0, "unknown")); },
    );
    return () => { active = false; };
  }, [retry, sync.at]);
  const audit = DEMO ? demoAudit : events ?? [];
  const search = query.trim().toLowerCase();
  const groups = groupByCorrelation(audit).map(([, events]) => events).filter((events) => (!filter || ["denied", "failed"].includes(important(events).outcome)) &&
    (!search || events.some((event) => `${event.correlationId} ${event.actorName} ${event.action} ${readableAction(event.action)} ${outcome[event.outcome].label} ${explanation(event) ?? ""}`.toLowerCase().includes(search))));
  return (
    <>
      <OpsHeader />
      <PageHeader level={2} title="Audit log" />
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="w-full max-w-sm"><Field label="Search audit log"><Input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Person, event, or reference" /></Field></div>
        <Button tone={filter ? "ink" : "ghost"} aria-pressed={filter} onClick={() => setFilter(!filter)}>Denied or failed</Button>
      </div>
      {error && <ProblemNotice problem={error} onRetry={() => { setError(undefined); setRetry((value) => value + 1); }} />}
      {!DEMO && events === undefined ? (!error && <Skeleton />) : groups.length ? <ol aria-label="Recent activity" className="divide-y divide-rule overflow-hidden rounded-xl border border-rule bg-white">
        {groups.map((events) => {
          const event = important(events);
          const { label, tone } = outcome[event.outcome];
          return <li key={event.correlationId}>
            <Link to={`/admin/operations/audit/${encodeURIComponent(event.correlationId)}`} className="grid gap-2 px-4 py-3.5 hover:bg-bus-soft sm:grid-cols-[minmax(0,1fr)_10rem_6rem] sm:items-center">
              <div className="min-w-0">
                <p className="font-semibold">{readableAction(event.action)}</p>
                <p className="break-words text-sm text-ink-2">{event.actorName}{explanation(event) ? ` · ${explanation(event)}` : ""}</p>
              </div>
              <time dateTime={new Date(event.at).toISOString()} className="text-sm tabular-nums text-ink-2">{timestamp(event.at, school.timezone)}</time>
              <span className="sm:justify-self-end"><Tag tone={tone}>{label}</Tag></span>
            </Link>
          </li>;
        })}
      </ol> : <Empty title={audit.length ? "No matching activity" : "No activity recorded"}>{audit.length ? "Clear the search or filter to show more events." : "School activity will appear here after the first recorded action."}</Empty>}
    </>
  );
}

function explain(evs: AuditEvent[]) {
  // shortcut: rule-based summary from the steps; the AI seat can replace this with a model-written one.
  const first = evs[0]!, denied = evs.find((e) => e.outcome === "denied"), failed = evs.filter((e) => e.outcome === "failed");
  const parts = [`It started when ${first.actorName} ${first.channel === "cron" ? "ran on schedule" : "sent something"}${first.detail ? ` (${first.detail})` : ""}.`];
  const ai = evs.filter((e) => e.actorKind === "agent" && e.action.startsWith("ai."));
  if (ai.length) parts.push(`The model read it as: ${ai.map((e) => e.detail).join("; ")}.`);
  if (denied) parts.push(`A rule check said no: ${denied.detail}. The model can't override that.`);
  if (failed.length) parts.push(`${failed.length} step failed and was retried: ${failed[0]!.detail}.`);
  parts.push(`Last step: ${evs[evs.length - 1]!.action}${evs[evs.length - 1]!.detail ? `, ${evs[evs.length - 1]!.detail}` : ""}.`);
  return parts.join(" ");
}


function useWhy(cid: string, evs: AuditEvent[] | undefined) {
  const [state, setState] = useState<{ status: "idle" | "loading" | "ok" | "error"; why?: TraceWhy; error?: ApiProblem }>({ status: "idle" });
  const ask = async () => {
    setState({ status: "loading" });
    try {
      const why = DEMO
        ? await mockRequest<TraceWhy>(() => ({ text: explain(evs!), source: "template", decidingEventId: (evs!.find((e) => e.outcome === "denied" || e.outcome === "failed") ?? evs![evs!.length - 1]!).id }), 700)
        : await api<TraceWhy>(`/api/trace/${encodeURIComponent(cid)}/why`);
      setState({ status: "ok", why });
    } catch (e) {
      setState({ status: "error", error: e instanceof ApiProblem ? e : new ApiProblem("Couldn't explain this one.", 0, "internal") });
    }
  };
  useEffect(() => setState({ status: "idle" }), [cid]);
  return { ...state, ask };
}

export function AdminTrace() {
  const { cid = "" } = useParams();
  const { audit, school } = useStore();
  const [details, setDetails] = useState<{ id: string; events?: AuditEvent[]; error?: ApiProblem }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (DEMO) return;
    let active = true;
    api<ApiAuditEvent[]>(`/api/audit?correlationId=${encodeURIComponent(cid)}&limit=500`).then(
      (entries) => { if (active) setDetails({ id: cid, events: entries.map(auditEvent) }); },
      (failure) => { if (active) setDetails({ id: cid, error: failure instanceof ApiProblem ? failure : new ApiProblem("Couldn't load the event.", 0, "unknown") }); },
    );
    return () => { active = false; };
  }, [cid, retry]);
  const current = details?.id === cid ? details : undefined;
  const evs = DEMO ? groupByCorrelation(audit).find(([c]) => c === cid)?.[1] ?? [] : current?.events;
  const why = useWhy(cid, evs);
  if (current?.error) return <ProblemNotice problem={current.error} onRetry={() => { setDetails(undefined); setRetry((value) => value + 1); }} />;
  if (!evs) return <Skeleton />;
  if (!evs.length) return <Empty title="No trace with that id">Check the id or go back to the <Link className="underline" to="/admin/operations/audit">audit timeline</Link>.</Empty>;
  const t0 = evs[0]!.at, cost = evs.reduce((t, e) => t + (e.costUsd ?? 0), 0), latency = evs.reduce((t, e) => t + (e.latencyMs ?? 0), 0);
  return (
    <>
      <p className="mb-2"><Link to="/admin/operations/audit" className="inline-flex items-center text-sm underline">← Audit timeline</Link></p>
      <PageHeader title={readableAction(important(evs).action)}>
        <Button tone="bus" disabled={why.status === "loading"} aria-controls="why-answer" onClick={() => void why.ask()}>{why.status === "loading" ? "Working it out…" : why.status === "ok" ? "Ask again" : "Why did this happen?"}</Button>
      </PageHeader>
      <div id="why-answer" aria-live="polite">
        {why.status === "ok" && why.why && (
          <Card className="bg-bus-soft p-5" as="div">
            <p className="text-lg leading-relaxed">{why.why.text}</p>
            <p className="mt-2 text-xs text-ink-2">{why.why.source === "model" ? "Written by the model from the steps below; check the highlighted step." : "Built from the rules, not the model."}</p>
          </Card>
        )}
        {why.status === "error" && why.error && <ProblemNotice compact problem={{ ...why.error, title: `Couldn't explain this one, so here is every step instead. ${why.error.title}` }} onRetry={() => void why.ask()} />}
      </div>
      <p className="mt-4 flex flex-wrap gap-4 text-sm text-ink-2"><span>{evs.length} steps</span><span>{latency} ms measured</span><span>${cost.toFixed(4)} model cost</span><span>{timestamp(t0, school.timezone)}</span></p>
      <details className="mt-2 text-sm text-ink-2"><summary className="cursor-pointer font-semibold">Reference</summary><code className="break-all">{cid}</code></details>
      <ol className="relative mt-6 space-y-0 border-l-2 border-ink pl-6">
        {evs.map((e) => (
          <li key={e.id} className={cx("relative pb-5", why.why?.decidingEventId === e.id && "mb-5 rounded-sm bg-pen-soft pb-0 outline-2 outline-offset-4 outline-pen")} aria-current={why.why?.decidingEventId === e.id ? "step" : undefined}>
            {why.why?.decidingEventId === e.id && <p className="font-mono text-[11px] font-semibold uppercase tracking-wider text-pen">Deciding step</p>}
            <span aria-hidden className={cx("absolute -left-[33px] grid size-4 place-items-center rounded-full border-2 border-ink text-[8px]", e.outcome === "ok" ? "bg-go" : e.outcome === "skipped" ? "bg-white" : "bg-pen")} />
            <p className="font-mono text-xs text-ink-2">+{Math.round((e.at - t0) / 1000)}s · <span aria-label={e.actorKind}>{actorIcon[e.actorKind]}</span> {e.actorKind} · {e.actorName}{e.channel ? ` · ${e.channel}` : ""}</p>
            <p className="mt-0.5 flex flex-wrap items-center gap-2"><span className="font-semibold">{readableAction(e.action)}</span><Tag tone={outcomeTone[e.outcome]}>{e.outcome}</Tag>{e.latencyMs != null && <span className="text-xs text-ink-2">{e.latencyMs} ms</span>}{e.costUsd != null && <span className="text-xs text-ink-2">${e.costUsd}</span>}</p>
            {explanation(e) && <p className="mt-1 text-sm">{explanation(e)}</p>}
            {(e.detail || e.resource) && <details className="mt-1 text-sm text-ink-2"><summary className="cursor-pointer">Technical details</summary>
              {e.detail && <p className="break-all">{e.detail}</p>}{e.resource && <p className="break-all">{e.resource}</p>}
            </details>}
          </li>
        ))}
      </ol>
    </>
  );
}

