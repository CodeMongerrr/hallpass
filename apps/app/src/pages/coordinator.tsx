// Coordinator portal: Overview · Teachers · Classes (docs/plans/school-ops-expansion.md, section 3).
// A coordinator sees the teachers and classes of their grades; attendance joins these screens with its API.
import { Link } from "react-router";
import { useStore, type State } from "../lib/store";
import { DEMO } from "../lib/api";
import { Avatar, Empty, PageHeader, Tabs, Tag, cx, plural } from "../ui/kit";
import { Tracker } from "./tracker";
import { TeacherAttendanceToday } from "./attendance";
import { MissingMarksList, MoveLesson } from "./cover-plan";
import { percentPresent, schoolDays } from "../lib/attendance";

/** The coordinator's classes (their grades); everyone else on these pages sees the whole school. */
function scope(s: State) {
  const ids = s.me?.role === "coordinator" && s.me.classIds ? new Set(s.me.classIds) : null;
  const classes = ids ? s.classes.filter((c) => ids.has(c.id)) : s.classes;
  const teacherIds = new Set(classes.flatMap((c) => c.teacherIds));
  return { classes, teachers: s.teachers.filter((t) => teacherIds.has(t.id)) };
}

/** Teachers away today and the periods nobody covers yet, from cover requests (real) or seeded leave (demo). */
function absences(s: State) {
  if (DEMO) {
    const away = new Set(s.checkins.filter((c) => c.status === "on_leave").map((c) => c.teacherId));
    const slots = s.timetable.filter((t) => away.has(t.teacherId));
    return { away, uncovered: slots.filter((t) => !s.coverApprovals[t.id]).map((t) => ({ id: t.id, teacherId: t.teacherId, classId: t.classId, start: t.start, end: t.end, subject: t.subject })) };
  }
  const open = s.coverRequests.filter((r) => r.state !== "declined" && r.state !== "cancelled");
  return {
    away: new Set(open.map((r) => r.absentTeacherId)),
    uncovered: open.filter((r) => !r.coverTeacherId).map((r) => ({ id: r.id, teacherId: r.absentTeacherId, classId: r.slot.classId ?? undefined, start: r.slot.start, end: r.slot.end, subject: r.slot.subject ?? undefined })),
  };
}

function Tile({ to, label, value, hint, alert }: { to: string; label: string; value: number; hint: string; alert?: boolean }) {
  return (
    <Link to={to} className={cx("block rounded-lg border-2 border-ink p-4 shadow-slip hover:bg-bus-soft", alert ? "bg-pen-soft" : "bg-white")}>
      <span className="block text-sm font-medium text-ink-2">{label}</span>
      <span className={cx("block font-display text-4xl font-black tabular-nums", alert && "text-pen")}>{value}</span>
      <span className="mt-1 block text-sm text-ink-2">{hint}</span>
    </Link>
  );
}

export function CoordOverview() {
  const s = useStore();
  const { classes, teachers } = scope(s);
  const { away, uncovered: all } = absences(s);
  const mineAway = teachers.filter((t) => away.has(t.id));
  const uncovered = all.filter((u) => classes.some((c) => c.id === u.classId)); // only the coordinator's grades
  const name = (id: string) => s.teachers.find((t) => t.id === id)?.name ?? "A teacher";
  return (
    <>
      <PageHeader kicker={new Date().toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })} title="Overview" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <Tile to="/coordinator/teachers" label="Teachers away today" value={mineAway.length} hint={mineAway.map((t) => t.name).join(", ") || "everyone in"} alert={mineAway.length > 0} />
        <Tile to="/coordinator/teachers/map#cover" label="Periods without cover" value={uncovered.length} hint={uncovered.length ? "plan cover now" : "all covered"} alert={uncovered.length > 0} />
        <Tile to="/coordinator/classes" label="Classes" value={classes.length} hint={`${plural(teachers.length, "teacher")}`} />
      </div>
      {uncovered.length > 0 && (
        <section className="mt-6 rounded-lg border-2 border-pen bg-white p-5 shadow-slip" aria-labelledby="uncovered-h">
          <h2 id="uncovered-h" className="text-lg font-extrabold">Periods without cover</h2>
          <ul className="mt-3 divide-y divide-rule">
            {uncovered.map((u) => (
              <li key={u.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <span className="tabular-nums"><strong>{u.start}–{u.end}</strong> · {s.classes.find((c) => c.id === u.classId)?.name} {u.subject} <span className="text-ink-2">· {name(u.teacherId)} away</span></span>
                <Link to="/coordinator/teachers/map#cover" className="inline-flex min-h-11 items-center rounded-md border-2 border-ink bg-pen px-3 font-semibold text-white">Plan cover</Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      <MissingMarksList />
      <MoveLesson />
      <div className="mt-6"><TeacherAttendanceToday teacherIds={teachers.map((t) => t.id)} /></div>
    </>
  );
}

function TeachersHeader() {
  return <><PageHeader title="Teachers" /><Tabs items={[["/coordinator/teachers", "Teachers"], ["/coordinator/teachers/map", "Staff map and cover"]]} /></>;
}

export function CoordTeachers() {
  const s = useStore();
  const { teachers } = scope(s);
  const { away } = absences(s);
  return (
    <>
      <TeachersHeader />
      {teachers.length === 0 ? <Empty title="No teachers in your grades yet" /> : (
        <ul className="divide-y divide-rule rounded-lg border-2 border-ink bg-white">
          {teachers.map((t) => (
            <li key={t.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <Avatar initials={t.initials} />
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">{t.name}</span>
                <span className="block text-sm text-ink-2">{t.subjects.join(", ") || "No subject set"} · {plural(s.timetable.filter((x) => x.teacherId === t.id).length, "period")} today · {t.coverThisWeek} cover this week{(() => { const d = schoolDays(s.attendance.reduce((m, r) => (r.date > m ? r.date : m), new Date().toLocaleDateString("en-CA")), 30); const p = percentPresent(s.attendance, t.id, d[0]!, d.at(-1)!); return p === null ? "" : ` · ${p}% attendance (30 days)`; })()}</span>
              </span>
              {away.has(t.id) ? <Tag tone="pen">away today</Tag> : <Tag tone="go">in</Tag>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function CoordMap() { return <><TeachersHeader /><Tracker embedded /></>; }

/** Classes in the coordinator's grades, with today's periods hit by an absence. */
export function CoordClasses() {
  const s = useStore();
  const { classes } = scope(s);
  const { uncovered } = absences(s);
  return (
    <>
      <PageHeader title="Classes" />
      {classes.length === 0 ? <Empty title="No classes in your grades yet" /> : (
        <ul className="grid gap-4 md:grid-cols-2">
          {classes.map((c) => {
            const hit = uncovered.filter((u) => u.classId === c.id);
            return (
              <li key={c.id} className={cx("rounded-lg border-2 p-5 shadow-slip", hit.length ? "border-pen bg-pen-soft" : "border-ink bg-white")}>
                <p className="text-sm text-ink-2">{c.grade}</p>
                <h2 className="font-display text-3xl font-black">{c.name}</h2>
                <p className="mt-2 text-sm">{plural(c.studentCount, "student")} · {plural(c.teacherIds.length, "teacher")}</p>
                {hit.length > 0
                  ? <p className="mt-2 font-semibold text-pen">{hit.length} period{hit.length > 1 ? "s" : ""} today without a teacher: {hit.map((u) => u.start).join(", ")}</p>
                  : <p className="mt-2 text-sm text-ink-2">Every period covered today.</p>}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
