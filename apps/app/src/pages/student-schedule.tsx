import { useEffect, useState } from "react";
import type { SchedulePeriod, SchoolSchedule } from "../../worker/api/types";
import { ApiProblem, DEMO, api } from "../lib/api";
import { useStore } from "../lib/store";
import { schoolDate } from "../lib/tracker";
import { Field, LinkButton, PageHeader, ProblemNotice, Select, Skeleton } from "../ui/kit";

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const weekday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay() || 7;

function PeriodList({ periods, selectTeacher }: { periods: SchedulePeriod[]; selectTeacher?: (id: string) => void }) {
  if (!periods.length) return <p className="p-4 text-sm text-ink-2">No periods scheduled for this day.</p>;
  return (
    <ol className="divide-y divide-rule">
      {periods.map((period) => (
        <li key={period.id} className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-3 px-4 py-2.5">
          <div className="text-sm font-semibold tabular-nums">{period.start}<span className="ml-1 text-xs font-normal text-ink-2">– {period.end}</span></div>
          <div className="min-w-0">
            <p className="break-words font-semibold">{period.subject ?? "Busy"}</p>
            <div className="flex flex-wrap items-center gap-x-2 text-sm text-ink-2">
              {selectTeacher && <button type="button" className="min-h-11 text-left font-semibold text-ink underline underline-offset-4" onClick={() => selectTeacher(period.teacher.id)}>{period.teacher.name}</button>}
              {period.roomName && <span>{period.roomName}</span>}
            </div>
          </div>
        </li>
      ))}
    </ol>
  );
}

/** The student's own periods, or a teacher's (other classes shown only as busy). Shared by Home and Timetable. */
export function useSchedule(teacher?: SchedulePeriod["teacher"]) {
  const { me, students, timetable, teachers, classes, rooms } = useStore();
  const [retry, setRetry] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; schedule?: SchoolSchedule; error?: ApiProblem }>();
  const key = `${teacher?.id ?? "mine"}/${retry}`;
  const current = loaded?.key === key ? loaded : undefined;
  useEffect(() => {
    if (DEMO) return;
    let active = true;
    api<SchoolSchedule>(`/api/schedule${teacher ? `?teacherId=${encodeURIComponent(teacher.id)}` : ""}`).then(
      (schedule) => { if (active) setLoaded({ key, schedule }); },
      (error) => { if (active) setLoaded({ key, error: error instanceof ApiProblem ? error : new ApiProblem("Couldn't load the timetable.", 0, "unknown") }); },
    );
    return () => { active = false; };
  }, [teacher, key]);
  const classId = students.find((person) => person.id === (me?.studentId ?? me?.userId))?.classId;
  const demoPeriods = DEMO ? timetable
    .filter((slot) => teacher ? slot.teacherId === teacher.id : slot.classId === classId)
    .map((slot): SchedulePeriod => {
      const shared = slot.classId === classId;
      return {
        id: slot.id, weekday: slot.weekday, start: slot.start, end: slot.end,
        teacher: { id: slot.teacherId, name: teachers.find((person) => person.id === slot.teacherId)?.name ?? "Teacher" },
        subject: shared ? slot.subject ?? null : null, className: shared ? classes.find((item) => item.id === slot.classId)?.name ?? null : null,
        roomName: shared ? rooms.find((room) => room.id === slot.roomId)?.name ?? null : null,
      };
    }).sort((a, b) => a.start.localeCompare(b.start)) : undefined;
  // A poor connection keeps the last timetable this device saw, with when it was saved.
  const cacheKey = `hallpass.schedule.${me?.userId ?? ""}.${teacher?.id ?? "mine"}`;
  useEffect(() => { if (current?.schedule) localStorage.setItem(cacheKey, JSON.stringify({ periods: current.schedule.periods, savedAt: Date.now() })); }, [current?.schedule, cacheKey]);
  const cached = !DEMO && current?.error ? readCache(cacheKey) : null;
  return { periods: demoPeriods ?? current?.schedule?.periods ?? cached?.periods, error: current?.error, savedAt: cached?.savedAt ?? null, retry: () => setRetry((v) => v + 1) };
}

function readCache(key: string): { periods: SchedulePeriod[]; savedAt: number } | null {
  try { const v = JSON.parse(localStorage.getItem(key) ?? "null"); return v && Array.isArray(v.periods) && typeof v.savedAt === "number" ? v : null; } catch { return null; }
}

export const todayWeekday = (tz: string) => weekday(schoolDate(tz));

function Schedule() {
  const { school } = useStore();
  const today = todayWeekday(school.timezone);
  const [day, setDay] = useState(today);
  const [teacher, setTeacher] = useState<SchedulePeriod["teacher"]>();
  const { periods, error, retry } = useSchedule(teacher);
  const visible = periods?.filter((period) => period.weekday === day) ?? [];

  return (
    <section aria-label={teacher ? `${teacher.name}'s schedule` : "My schedule"} className="overflow-hidden rounded-xl border border-rule bg-white">
      <div className="flex flex-wrap items-end justify-between gap-2 border-b border-rule px-4 py-3">
        <div><h2 className="text-lg font-bold">{teacher ? `${teacher.name}'s schedule` : "My schedule"}</h2>
          {teacher && <button type="button" className="min-h-11 text-sm font-semibold underline underline-offset-4" onClick={() => setTeacher(undefined)}>Back to my schedule</button>}
        </div>
        <Field label="Day"><Select value={day} onChange={(event) => setDay(Number(event.target.value))}>{DAYS.map((label, i) => <option key={label} value={i + 1}>{i + 1 === today ? `${label} (today)` : label}</option>)}</Select></Field>
      </div>
      {error ? <div className="p-4"><ProblemNotice problem={error} onRetry={retry} /></div> :
        periods === undefined ? <div className="p-4"><Skeleton /></div> :
        <PeriodList periods={visible} selectTeacher={!teacher ? (id) => {
          const selected = visible.find((period) => period.teacher.id === id)?.teacher;
          if (selected) setTeacher(selected);
        } : undefined} />}
    </section>
  );
}

export function StudentSchedule() {
  return <><PageHeader title="Timetable"><LinkButton to="/student" tone="ghost">My work</LinkButton></PageHeader><div className="max-w-3xl"><Schedule /></div></>;
}
