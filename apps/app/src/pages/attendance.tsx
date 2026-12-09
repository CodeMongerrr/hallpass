// Attendance screens (plan decisions 2-3, section 3): the teacher's one-tap class roster and its history, the
// coordinator's teacher attendance (marking a teacher away opens cover) and the admin's school-wide view.
// Real mode uses Backend's attendance API (be/attendance); demo mode the seeded school.
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { actions, useStore, write, type State } from "../lib/store";
import { DEMO, useMutation } from "../lib/api";
import { remote } from "../lib/remote";
import { STATUS_LABEL, currentByDay, currentOn, flagReason, percentPresent, schoolDays } from "../lib/attendance";
import type { AttendanceRow, AttendanceStatus } from "../mocks/types";
import { Button, Card, Drawer, Empty, Field, Input, ProblemNotice, Select, Tag, cx } from "../ui/kit";

const STATUSES: AttendanceStatus[] = ["present", "absent", "late", "leave"];
const TONE: Record<AttendanceStatus, string> = { present: "bg-go text-white", absent: "bg-pen text-white", late: "bg-bus text-ink", leave: "bg-sky text-white" };
const today = (s: State) => s.attendance.reduce((d, r) => (r.date > d ? r.date : d), new Date().toLocaleDateString("en-CA"));
/** Why a student needs a look: the server's concerns in real mode, the same rules locally in demo mode. */
function concern(s: State, id: string, from: string, to: string) {
  if (DEMO) return flagReason(s.attendance, id, from, to);
  const c = s.attendanceConcerns.find((x) => x.subjectId === id);
  if (!c) return null;
  return c.reasons.includes("absent_streak") ? `absent ${c.streak} days in a row` : `${c.percent ?? 0}% attendance`;
}
const fmtDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });

/** Four big buttons, one per status; the pressed one is filled. Shape plus label, never colour alone. */
function StatusButtons({ value, onPick, who, disabled, pending }: { value?: AttendanceStatus; onPick: (s: AttendanceStatus) => void; who: string; disabled?: boolean; pending?: AttendanceStatus }) {
  return (
    <div role="group" aria-label={`Attendance for ${who}`} aria-busy={pending ? true : undefined} className="grid grid-cols-4 gap-1 sm:w-80">
      {STATUSES.map((st) => (
        <button key={st} type="button" disabled={disabled} aria-pressed={value === st} aria-busy={pending === st || undefined} onClick={() => onPick(st)}
          className={cx("min-h-11 rounded-md border-2 border-ink px-1 text-sm font-semibold disabled:opacity-50", pending === st && "animate-pulse", value === st ? TONE[st] : "bg-white hover:bg-bus-soft")}>
          {pending === st ? "Saving…" : STATUS_LABEL[st]}
        </button>
      ))}
    </div>
  );
}

/** Teacher: today's roster, one tap per student, "mark all present", corrections append (never overwrite). */
export function ClassAttendance({ classId }: { classId: string }) {
  const s = useStore();
  const [date, setDate] = useState(() => today(s));
  // Unsaved marks live in this browser until they're saved, so a dropped connection or a reload loses nothing.
  const draftKey = `hallpass.rollcall.${classId}.${date}`;
  const readDraft = (key: string): Record<string, AttendanceStatus> => { try { return JSON.parse(localStorage.getItem(key) ?? "{}"); } catch { return {}; } };
  const [draft, setDraftRaw] = useState<Record<string, AttendanceStatus>>(() => readDraft(draftKey));
  const [restored, setRestored] = useState(() => Object.keys(readDraft(draftKey)).length);
  const setDraft = (d: Record<string, AttendanceStatus>) => { setDraftRaw(d); if (Object.keys(d).length) localStorage.setItem(draftKey, JSON.stringify(d)); else localStorage.removeItem(draftKey); };
  const [saved, setSaved] = useState("");
  const [reason, setReason] = useState("");
  const m = useMutation(write(
    (k, marks: Parameters<typeof actions.markAttendance>[0]) => remote.markStudents(k, { classId, date: marks[0]!.date, only: true,
      exceptions: marks.map((x) => ({ studentId: x.subjectId, status: x.status, ...(currentOn(s.attendance, x.subjectId, x.date) && reason.trim() ? { note: reason.trim() } : {}) })) }),
    actions.markAttendance,
  ));
  const students = s.students.filter((x) => x.classId === classId);
  const days30 = schoolDays(today(s), 30);
  if (students.length === 0) return <Empty title="No students on the roster yet" />;

  const current = (id: string) => currentOn(s.attendance, id, date);
  const value = (id: string) => draft[id] ?? current(id)?.status;
  const changed = students.filter((st) => draft[st.id] && draft[st.id] !== current(st.id)?.status);
  const unmarked = students.filter((st) => !value(st.id)).length;
  const pick = (id: string, st: AttendanceStatus) => { setDraft({ ...draft, [id]: st }); setSaved(""); };
  const corrections = changed.filter((st) => current(st.id)).length;
  const save = async () => {
    if (await m.run(changed.map((st) => ({ subjectKind: "student" as const, subjectId: st.id, classId, date, status: draft[st.id]! })))) {
      const tally = STATUSES.map((k) => [k, changed.filter((st) => draft[st.id] === k).length] as const).filter(([, n]) => n).map(([k, n]) => `${n} ${STATUS_LABEL[k].toLowerCase()}`).join(", ");
      setSaved(`Saved for ${fmtDay(date)}: ${tally}.${corrections ? ` ${corrections} correction${corrections > 1 ? "s" : ""} kept in the history.` : ""}`);
      setDraft({});
      setReason("");
      setRestored(0);
    }
  };
  return (
    <>
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <Field label="Day"><Input type="date" value={date} max={today(s)} onChange={(e) => { const d = readDraft(`hallpass.rollcall.${classId}.${e.target.value}`); setDate(e.target.value); setDraftRaw(d); setRestored(Object.keys(d).length); setSaved(""); }} /></Field>
        <Button tone="ghost" onClick={() => { setDraft(Object.fromEntries(students.map((st) => [st.id, "present" as const]))); setSaved(""); }}>Mark all present</Button>
        <p className="pb-2 text-sm text-ink-2">{unmarked ? `${unmarked} not marked yet` : "Everyone marked"}</p>
      </div>
      {restored > 0 && changed.length > 0 && <p role="status" className="mb-3 rounded-md border-2 border-bus bg-bus-soft p-3 text-sm font-semibold">Picked up where you left off: {restored} unsaved {restored === 1 ? "mark" : "marks"} from this device. Check them, then save.</p>}
      <ul className="divide-y divide-rule rounded-lg border-2 border-ink bg-white">
        {students.map((st) => {
          const cur = current(st.id), flag = concern(s, st.id, days30[0]!, days30.at(-1)!);
          return (
            <li key={st.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <span className="min-w-0">
                <span className="block font-semibold">{st.name}</span>
                <span className="flex flex-wrap gap-1">
                  {flag && <Tag tone="pen">{flag}</Tag>}
                  {cur?.supersedesId && <Tag>corrected</Tag>}
                  {draft[st.id] && draft[st.id] !== cur?.status && <Tag tone="bus">{cur ? "changing" : "new"}</Tag>}
                </span>
              </span>
              <StatusButtons who={st.name} value={value(st.id)} onPick={(v) => pick(st.id, v)} />
            </li>
          );
        })}
      </ul>
      <div className="sticky bottom-[calc(4.5rem+env(safe-area-inset-bottom))] mt-4 flex flex-wrap items-center gap-3 rounded-lg border-2 border-ink bg-paper p-3 shadow-slip lg:bottom-4">
        {corrections > 0 && <Field label={`Why ${corrections === 1 ? "this mark changes" : "these marks change"}`}><Input value={reason} maxLength={300} placeholder="Came in late, marked by mistake…" onChange={(e) => setReason(e.target.value)} /></Field>}
        <Button tone="bus" loading={m.pending} disabled={!changed.length || (corrections > 0 && !reason.trim())} onClick={() => void save()}>{m.pending ? "Saving…" : changed.length ? `Save ${changed.length} mark${changed.length > 1 ? "s" : ""}` : "Nothing to save"}</Button>
        <p role="status" className="text-sm font-semibold text-go">{saved}</p>
      </div>
      {m.error && <div className="mt-3"><ProblemNotice compact problem={m.error} /></div>}
    </>
  );
}

const PERIODS = [[7, "Last 7 school days"], [30, "Last 30 school days"]] as const;

/** Teacher: who is attending, over a period, with day-by-day history in a drawer. */
export function ClassAttendanceHistory({ classId }: { classId: string }) {
  const s = useStore();
  const [period, setPeriod] = useState<7 | 30>(30);
  const [open, setOpen] = useState<string | null>(null);
  const days = schoolDays(today(s), period), from = days[0]!, to = days.at(-1)!;
  const students = s.students.filter((x) => x.classId === classId).map((st) => {
    const byDay = [...currentByDay(s.attendance, st.id).values()].filter((r) => r.date >= from && r.date <= to);
    return { st, pct: percentPresent(s.attendance, st.id, from, to), absent: byDay.filter((r) => r.status === "absent").length, late: byDay.filter((r) => r.status === "late").length, flag: concern(s, st.id, from, to) };
  }).sort((a, b) => (a.pct ?? 101) - (b.pct ?? 101));
  const sel = students.find((x) => x.st.id === open);
  return (
    <>
      <div className="mb-4 max-w-xs"><Field label="Period"><Select value={period} onChange={(e) => setPeriod(Number(e.target.value) as 7 | 30)}>{PERIODS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field></div>
      <div className="overflow-x-auto rounded-lg border-2 border-ink bg-white">
        <table className="w-full text-left text-sm">
          <thead className="border-b-2 border-ink bg-paper"><tr>{["Student", "Present", "Absent", "Late", ""].map((h) => <th key={h} scope="col" className="px-3 py-2 font-semibold">{h}</th>)}</tr></thead>
          <tbody className="divide-y divide-rule">
            {students.map(({ st, pct, absent, late, flag }) => (
              <tr key={st.id} className={cx(flag && "bg-pen-soft")}>
                <th scope="row" className="px-3 py-2 font-semibold">{st.name}{flag && <span className="block text-xs font-normal text-pen">{flag}</span>}</th>
                <td className={cx("px-3 py-2 tabular-nums", pct !== null && pct < 75 && "font-bold text-pen")}>{pct === null ? "–" : `${pct}%`}</td>
                <td className="px-3 py-2 tabular-nums">{absent}</td>
                <td className="px-3 py-2 tabular-nums">{late}</td>
                <td className="px-3 py-2"><button type="button" className="min-h-11 underline" onClick={() => setOpen(st.id)}>Day by day</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-ink-2">Late counts as present; leave is excused and left out. Flagged by the school's rule: under 85% over 30 days, or absent 3 days in a row.</p>
      <Drawer open={!!sel} onClose={() => setOpen(null)} title={sel ? `${sel.st.name}: ${PERIODS.find(([v]) => v === period)![1].toLowerCase()}` : ""}>
        {sel && <DayByDay rows={s.attendance} subjectId={sel.st.id} days={days} />}
      </Drawer>
    </>
  );
}

function DayByDay({ rows, subjectId, days }: { rows: AttendanceRow[]; subjectId: string; days: string[] }) {
  const byDay = currentByDay(rows, subjectId);
  return (
    <ol className="divide-y divide-rule">
      {[...days].reverse().map((d) => {
        const r = byDay.get(d);
        const history = rows.filter((x) => x.subjectId === subjectId && x.date === d).sort((a, b) => a.at.localeCompare(b.at));
        return (
          <li key={d} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span className="tabular-nums">{fmtDay(d)}</span>
            <span className="flex items-center gap-2">
              {history.length > 1 && <span className="text-xs text-ink-2">was {history.slice(0, -1).map((h) => STATUS_LABEL[h.status].toLowerCase()).join(", then ")}</span>}
              {r ? <span className={cx("rounded px-2 py-0.5 text-xs font-semibold", TONE[r.status])}>{STATUS_LABEL[r.status]}</span> : <span className="text-xs text-ink-2">not marked</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Coordinator: today's teacher attendance. Absent or leave opens cover for that teacher's periods. */
export function TeacherAttendanceToday({ teacherIds }: { teacherIds: string[] }) {
  const s = useStore();
  const [note, setNote] = useState("");
  const [opened, setOpened] = useState<number | null>(null);
  const m = useMutation(write(
    async (k, marks: Parameters<typeof actions.markAttendance>[0]) => setOpened((await remote.markTeachers(k, { date: marks[0]!.date, entries: marks.map((x) => ({ teacherId: x.subjectId, status: x.status })) })).coverOpened),
    actions.markAttendance,
  ));
  const date = today(s);
  const teachers = s.teachers.filter((t) => teacherIds.includes(t.id));
  const mark = async (teacherId: string, status: AttendanceStatus) => {
    if (await m.run([{ subjectKind: "teacher", subjectId: teacherId, date, status }])) {
      const t = s.teachers.find((x) => x.id === teacherId)!, periods = s.timetable.filter((x) => x.teacherId === teacherId).length;
      const n = opened ?? periods; // the server says how many cover requests it opened; demo counts the timetable
      setNote(status === "absent" || status === "leave" ? `${t.name} marked ${STATUS_LABEL[status].toLowerCase()}. Cover is open for ${n} period${n === 1 ? "" : "s"} today.` : `${t.name} marked ${STATUS_LABEL[status].toLowerCase()}.`);
    }
  };
  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-extrabold">Teacher attendance today</h2>
        <Link to="/coordinator/teachers/map#cover" className="inline-flex min-h-11 items-center text-sm font-semibold underline">Cover desk</Link>
      </div>
      <ul className="mt-3 divide-y divide-rule">
        {teachers.map((t) => (
          <li key={t.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <span className="font-semibold">{t.name}</span>
            <StatusButtons who={t.name} disabled={m.pending} pending={m.pending && m.pendingArgs?.[0]?.[0]?.subjectId === t.id ? m.pendingArgs[0][0].status : undefined} value={currentOn(s.attendance, t.id, date)?.status} onPick={(v) => void mark(t.id, v)} />
          </li>
        ))}
      </ul>
      <p role="status" className="mt-2 min-h-5 text-sm font-semibold text-go">{note}</p>
      {m.error && <ProblemNotice compact problem={m.error} />}
    </Card>
  );
}

/** Admin: school-wide attendance with filters and a daily trend. */
export function AdminAttendance() {
  const s = useStore();
  const [kind, setKind] = useState<"student" | "teacher">("student");
  const [grade, setGrade] = useState("");
  const [classId, setClassId] = useState("");
  const [status, setStatus] = useState<"" | AttendanceStatus>("");
  const [range, setRange] = useState<7 | 30>(7);
  const days = useMemo(() => schoolDays(today(s), range), [s, range]);
  const grades = [...new Set(s.classes.map((c) => c.grade))];
  const classes = s.classes.filter((c) => !grade || c.grade === grade);
  const inScope = (r: AttendanceRow) => r.subjectKind === kind && (kind === "teacher" || ((!grade || classes.some((c) => c.id === r.classId)) && (!classId || r.classId === classId)));
  // Current rows only (corrections applied), per subject and day.
  const latest = new Map<string, AttendanceRow>();
  for (const r of s.attendance) if (inScope(r) && r.date >= days[0]! && r.date <= days.at(-1)!) { const k = `${r.subjectId}|${r.date}`; const c = latest.get(k); if (!c || r.at > c.at) latest.set(k, r); }
  const rows = [...latest.values()];
  const trend = days.map((d) => { const day = rows.filter((r) => r.date === d && r.status !== "leave"); return { d, pct: day.length ? Math.round((day.filter((r) => r.status !== "absent").length / day.length) * 100) : null }; });
  const shown = rows.filter((r) => !status || r.status === status).sort((a, b) => b.date.localeCompare(a.date));
  const name = (r: AttendanceRow) => r.subjectName || r.subjectId;
  return (
    <>
      <div className="mb-4 grid grid-cols-2 gap-3 sm:flex sm:flex-wrap sm:items-end">
        <Field label="Who"><Select value={kind} onChange={(e) => setKind(e.target.value as "student" | "teacher")}><option value="student">Students</option><option value="teacher">Teachers</option></Select></Field>
        {kind === "student" && <Field label="Grade"><Select value={grade} onChange={(e) => { setGrade(e.target.value); setClassId(""); }}><option value="">All grades</option>{grades.map((g) => <option key={g}>{g}</option>)}</Select></Field>}
        {kind === "student" && <Field label="Class"><Select value={classId} onChange={(e) => setClassId(e.target.value)}><option value="">All classes</option>{classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>}
        <Field label="Status"><Select value={status} onChange={(e) => setStatus(e.target.value as "" | AttendanceStatus)}><option value="">Any status</option>{STATUSES.map((k) => <option key={k} value={k}>{STATUS_LABEL[k]}</option>)}</Select></Field>
        <Field label="Period"><Select value={range} onChange={(e) => setRange(Number(e.target.value) as 7 | 30)}>{PERIODS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
      </div>
      <Card className="p-5">
        <h2 className="text-lg font-extrabold">Present each day</h2>
        <div className="mt-3 flex h-32 items-end gap-1" role="img" aria-label={`Daily attendance: ${trend.map((t) => `${fmtDay(t.d)} ${t.pct ?? "none"}%`).join(", ")}`}>
          {trend.map((t) => (
            <div key={t.d} className="flex flex-1 flex-col items-center gap-1">
              <span className="text-[10px] tabular-nums text-ink-2">{t.pct ?? ""}</span>
              <div className={cx("w-full rounded-t-sm border border-ink", t.pct !== null && t.pct < 85 ? "bg-pen" : "bg-go")} style={{ height: `${(t.pct ?? 0) * 0.9}px` }} />
            </div>
          ))}
        </div>
        <p className="mt-2 text-xs text-ink-2">Red under 85%. Late counts as present; leave is left out.</p>
      </Card>
      <h2 className="mt-6 mb-2 text-lg font-extrabold">{shown.length} mark{shown.length === 1 ? "" : "s"}</h2>
      {shown.length === 0 ? <Empty title="No marks match these filters" /> : (
        <ul className="divide-y divide-rule rounded-lg border-2 border-ink bg-white">
          {shown.slice(0, 50).map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-sm">
              <span><strong>{name(r)}</strong>{r.classId && <span className="text-ink-2"> · {s.classes.find((c) => c.id === r.classId)?.name}</span>}</span>
              <span className="flex items-center gap-2"><span className="tabular-nums text-ink-2">{fmtDay(r.date)}</span><span className={cx("rounded px-2 py-0.5 text-xs font-semibold", TONE[r.status])}>{STATUS_LABEL[r.status]}</span></span>
            </li>
          ))}
        </ul>
      )}
      {shown.length > 50 && <p className="mt-2 text-sm text-ink-2">Showing the newest 50. Narrow the filters to see the rest.</p>}
    </>
  );
}
