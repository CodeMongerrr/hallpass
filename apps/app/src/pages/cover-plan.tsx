// #77: what a coordinator needs today beyond cover: classes with learners still unmarked, and moving a lesson to
// another room for the day. Real mode only.
import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { MissingMarks, RoomChange } from "../../worker/api/types";
import { ApiProblem, DEMO, api, useMutation } from "../lib/api";
import { schoolDate } from "../lib/tracker";
import { useStore } from "../lib/store";
import { Button, Field, ProblemNotice, Select, cx } from "../ui/kit";

/** Unmarked is not absent: a class shows here until every learner has a mark for the day. */
export function MissingMarksList({ classIds }: { classIds?: string[] }) {
  const s = useStore();
  const date = schoolDate(s.school.timezone);
  const [rows, setRows] = useState<MissingMarks[]>();
  const [error, setError] = useState<ApiProblem>();
  const load = () => api<MissingMarks[]>(`/api/attendance/missing?date=${date}`).then((r) => { setRows(r); setError(undefined); },
    (e) => setError(e instanceof ApiProblem ? e : new ApiProblem("Couldn't load missing marks.", 0, "unknown")));
  useEffect(() => { if (!DEMO) void load(); }, [date, s.sync.at]);
  if (DEMO) return null;
  const shown = classIds ? rows?.filter((r) => classIds.includes(r.classId)) : rows;
  return (
    <section className={cx("mt-6 rounded-lg border-2 bg-white p-5 shadow-slip", shown?.length ? "border-pen" : "border-ink")} aria-labelledby="missing-h">
      <h2 id="missing-h" className="text-lg font-extrabold">Missing marks{shown ? ` · ${shown.length}` : ""}</h2>
      {error ? <ProblemNotice problem={error} compact onRetry={() => void load()} />
        : !shown ? <p className="mt-2 text-sm text-ink-2">Checking roll calls…</p>
        : shown.length === 0 ? <p className="mt-2 text-sm text-ink-2">Every class has a roll call for today.</p>
        : <ul className="mt-3 divide-y divide-rule">{shown.map((r) => (
          <li key={r.classId} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
            <span><strong>{r.className}</strong> · {r.marked ? `${r.students - r.marked} of ${r.students} learners unmarked` : "no roll call yet"}</span>
            <Link to={`/coordinator/classes`} className="inline-flex min-h-11 items-center rounded-md border-2 border-ink px-3 font-semibold">Open class</Link>
          </li>))}</ul>}
    </section>
  );
}

/** Move one of today's lessons in the coordinator's classes to a free room, for today only. */
export function MoveLesson() {
  const s = useStore();
  const date = schoolDate(s.school.timezone);
  const weekday = ((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
  const scope = s.me?.role === "coordinator" ? new Set(s.me.classIds ?? []) : null;
  const lessons = s.timetable.filter((x) => x.weekday === weekday && x.classId && (!scope || scope.has(x.classId))).sort((a, b) => a.start.localeCompare(b.start));
  const [slotId, setSlot] = useState("");
  const [roomId, setRoom] = useState("");
  const [done, setDone] = useState<RoomChange>();
  const move = useMutation(async (idemKey) => { setDone(await api<RoomChange>("/api/room-changes", { method: "POST", idemKey, body: { slotId, date, roomId } })); });
  if (DEMO || !lessons.length) return null;
  const label = (id: string) => { const x = lessons.find((l) => l.id === id)!; return `${x.start}–${x.end} · ${s.classes.find((c) => c.id === x.classId)?.name ?? ""} ${x.subject ?? ""}`; };
  return (
    <section className="mt-6 rounded-lg border-2 border-ink bg-white p-5 shadow-slip" aria-labelledby="move-h">
      <h2 id="move-h" className="text-lg font-extrabold">Move a lesson today</h2>
      <p className="text-sm text-ink-2">The teacher sees the new room under "What changed today". The usual timetable stays as it is.</p>
      <form className="mt-3 flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); setDone(undefined); if (slotId && roomId) void move.run(); }}>
        <Field label="Lesson"><Select value={slotId} onChange={(e) => setSlot(e.target.value)}><option value="">Choose a lesson</option>{lessons.map((l) => <option key={l.id} value={l.id}>{label(l.id)}</option>)}</Select></Field>
        <Field label="New room"><Select value={roomId} onChange={(e) => setRoom(e.target.value)}><option value="">Choose a room</option>{s.rooms.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</Select></Field>
        <Button loading={move.pending} disabled={!slotId || !roomId}>{move.pending ? "Moving…" : "Move lesson"}</Button>
      </form>
      {move.error && <div className="mt-2"><ProblemNotice problem={move.error} compact /></div>}
      {done && <p role="status" className="mt-2 text-sm font-semibold text-go">{label(done.slotId)} is in {done.roomName} today.</p>}
    </section>
  );
}
