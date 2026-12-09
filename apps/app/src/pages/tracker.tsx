// Teacher tracker (PLAN section 5): the school's own floor plan, drawn from rooms (x, y, w, h, floor).
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { actions, useStore, write, type State } from "../lib/store";
import { ApiProblem, DEMO, mockWrite, useMutation } from "../lib/api";
import { remote, today } from "../lib/remote";
import type * as T from "../../worker/api/types";
import { PERIODS } from "../mocks/data";
import type { Room, TeacherStatus } from "../mocks/types";
import { DAY_END as DEFAULT_END, DAY_START as DEFAULT_START, ago, atSchoolMinute, daySegments, fromMin, minuteOf, positionAt, rankCovers, schoolMinute, segmentAt, toMin, type Position, type Segment } from "../lib/tracker";
import { Button, Card, Field, PageHeader, ProblemNotice, Select, cx } from "../ui/kit";

type Status = TeacherStatus | "unknown";
const STATUS: Record<Status, { label: string; fill: string; text: string }> = {
  in_room: { label: "In class", fill: "var(--hp-yellow)", text: "var(--hp-on-yellow)" },
  free: { label: "Free", fill: "var(--hp-success-soft)", text: "var(--hp-success)" },
  on_duty: { label: "On duty", fill: "var(--hp-info-soft)", text: "var(--hp-info)" },
  off_campus: { label: "Off campus", fill: "#e7e3da", text: "var(--hp-ink-muted)" },
  on_leave: { label: "On leave", fill: "var(--hp-pen-soft)", text: "var(--hp-pen)" },
  unknown: { label: "Unknown", fill: "#ffffff", text: "var(--hp-ink-muted)" },
};
const ROOM_FILL: Record<Room["kind"], string> = { classroom: "#ffffff", lab: "#f4f9ff", staff: "#fff8e1", office: "#f7f3ea", hall: "#fbf8f1", ground: "#eef6e8", other: "#f7f3ea" };

/** Shape carries the status as well as colour, so it reads in greyscale. */
function Marker({ status, x, y, r }: { status: Status; x: number; y: number; r: number }) {
  const { fill } = STATUS[status], common = { fill, stroke: "var(--hp-ink)", strokeWidth: 2.5 };
  switch (status) {
    case "free": return <rect x={x - r} y={y - r} width={r * 2} height={r * 2} rx={4} {...common} />;
    case "on_duty": return <polygon points={`${x},${y - r * 1.25} ${x + r * 1.25},${y} ${x},${y + r * 1.25} ${x - r * 1.25},${y}`} {...common} />;
    case "off_campus": return <polygon points={`${x},${y - r * 1.2} ${x + r * 1.15},${y + r * 0.9} ${x - r * 1.15},${y + r * 0.9}`} {...common} />;
    case "on_leave": return <><circle cx={x} cy={y} r={r} {...common} /><path d={`M${x - r * 0.7} ${y - r * 0.7}L${x + r * 0.7} ${y + r * 0.7}`} stroke="var(--hp-pen)" strokeWidth={3} /></>;
    default: return <circle cx={x} cy={y} r={r} {...common} strokeDasharray={status === "unknown" ? "4 3" : undefined} />;
  }
}

function sourceText(p: Position, now: number) {
  if (p.source === "leave") return "reported leave today";
  if (p.source === "checkin") return p.since ? `checked in ${ago(p.since, now)}` : "checked in";
  if (p.source === "timetable") return p.until ? `per timetable, until ${p.until}` : "per timetable";
  return "no check-in or timetable";
}

function useClock() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);
  return now;
}

/** Real mode: GET /api/tracker for the viewed minute, refetched on every school reload (live events, reconnect). */
function useWhereabouts(minute: number, isNow: boolean, tz: string, syncAt: number | null, onDuty: boolean) {
  const [data, setData] = useState<{ positions: Position[] | null; error: ApiProblem | null }>({ positions: null, error: null });
  useEffect(() => {
    if (DEMO) return;
    // Privacy: no positions at all outside the school's duty hours. Clears what was shown; refetches when duty starts.
    if (!onDuty) { setData({ positions: [], error: null }); return; }
    let live = true;
    // "Now" asks for this instant, so a check-in made a moment ago counts; other times use the viewed minute.
    const at = isNow ? new Date() : atSchoolMinute(tz, minute);
    const t = setTimeout(() => remote.tracker(at).then((list) => {
      if (!live) return;
      setData({ error: null, positions: list.map((w) => ({
        teacherId: w.teacherId, roomId: w.roomId ?? undefined,
        status: w.status === "in_class" ? "in_room" : w.status,
        source: w.source,
        // Age is relative to the instant asked about, not to the wall clock.
        since: w.ageMinutes == null ? undefined : at.getTime() - w.ageMinutes * 60_000, until: w.until ?? undefined,
      })) });
    }, (e) => live && setData((d) => ({ ...d, error: e instanceof ApiProblem ? e : new ApiProblem("Couldn't load where teachers are.", 0, "internal") }))), 200); // debounce the scrubber
    return () => { live = false; clearTimeout(t); };
  }, [minute, isNow, tz, syncAt, onDuty]);
  return data;
}

/** Real mode cover desk: GET /api/cover for today, ranked candidates from the server, one-tap assign. */
function CoverDeskLive({ s, canApprove }: { s: State; canApprove: boolean }) {
  const [list, setList] = useState<T.CoverRequest[] | null>(null);
  const [error, setError] = useState<ApiProblem | null>(null);
  const [away, setAway] = useState("");
  const seq = useRef(0); // a slow older reload must not overwrite a newer one
  const reload = () => { const n = ++seq.current; return remote.cover(today(s.school.timezone)).then((x) => { if (n === seq.current) { setList(x); setError(null); } }, (e) => { if (n === seq.current) setError(e instanceof ApiProblem ? e : new ApiProblem("Couldn't load cover.", 0, "internal")); }); };
  const [done, setDone] = useState("");
  useEffect(() => { void reload(); }, [s.sync.at]);
  // A failed assign (say, someone else assigned it first) still reloads, so a stale Approve doesn't linger.
  const assign = useMutation(async (k: string, id: string, teacherId: string) => {
    try { await remote.assignCover(k, id, teacherId); setDone(`${s.teachers.find((t) => t.id === teacherId)?.name ?? "The teacher"} is covering. They and the class group will be told.`); }
    finally { await reload(); }
  });
  const leave = useMutation(async (k: string, teacherId?: string) => {
    const r = await remote.reportLeave(k, today(s.school.timezone), teacherId);
    setDone(`${r.length} period${r.length === 1 ? "" : "s"} need cover today.`);
    await actions.load();
  });
  const name = (id: string) => s.teachers.find((t) => t.id === id)?.name ?? "a teacher";
  const byTeacher = new Map<string, T.CoverRequest[]>();
  for (const r of (list ?? []).filter((x) => x.state !== "declined" && x.state !== "cancelled")) byTeacher.set(r.absentTeacherId, [...(byTeacher.get(r.absentTeacherId) ?? []), r]);
  return (
    <Card className="p-5" as="section">
      <h2 id="cover" className="scroll-mt-20 text-xl font-black">Cover desk</h2>
      {error && <div className="mt-3"><ProblemNotice compact problem={error} onRetry={() => void reload()} /></div>}
      {!list && !error && <p className="mt-2 text-ink-2" role="status">Loading today's cover…</p>}
      {list?.length === 0 && <p className="mt-2 text-ink-2">Nobody is away today.</p>}
      {[...byTeacher].map(([tid, reqs]) => (
        <div key={tid} className="mt-3">
          <p className="font-semibold">{name(tid)} is away · <span className="font-normal text-ink-2">{reqs.filter((r) => r.state === "assigned").length}/{reqs.length} {reqs.length === 1 ? "period" : "periods"} covered</span></p>
          <ol className="mt-3 space-y-3">
            {reqs.sort((a, b) => a.slot.start.localeCompare(b.slot.start)).map((r) => (
              <li key={r.id} className={cx("rounded-md border-2 p-3", r.coverTeacherId ? "border-go bg-go-soft" : "border-pen bg-white")}>
                <p className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="font-semibold tabular-nums">{r.slot.start}–{r.slot.end} · {s.classes.find((x) => x.id === r.slot.classId)?.name} {r.slot.subject}</span>
                  <span className="text-sm text-ink-2">{s.rooms.find((x) => x.id === r.slot.roomId)?.name}</span>
                </p>
                {r.coverTeacherId ? <p className="mt-1 text-sm font-semibold text-go">✓ {name(r.coverTeacherId)} is covering.</p> : (
                  <ul className="mt-2 space-y-1.5">
                    {r.candidates.length === 0 && <li className="text-sm text-pen">Nobody is free this period. Merge with a parallel class or use a supervised study hall.</li>}
                    {r.candidates.slice(0, 3).map((c, i) => (
                      <li key={c.teacherId} className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm"><strong>{i + 1}. {c.name}</strong> <span className="text-ink-2">· {[c.sameSubject && "same subject", c.sameBuilding && "same block", c.coversThisWeek === 0 ? "no cover this week" : `${c.coversThisWeek} cover this week`].filter(Boolean).join(", ")}</span></span>
                        {canApprove && <Button tone={i === 0 ? "ink" : "ghost"} className="min-h-11 px-3 py-1 text-sm" loading={assign.pending && assign.pendingArgs?.[0] === r.id && assign.pendingArgs?.[1] === c.teacherId} disabled={assign.pending} aria-label={`Approve ${c.name} to cover ${r.slot.start}`} onClick={() => void assign.run(r.id, c.teacherId)}>{assign.pending && assign.pendingArgs?.[0] === r.id && assign.pendingArgs?.[1] === c.teacherId ? "Approving…" : "Approve"}</Button>}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ol>
        </div>
      ))}
      <p role="status" className="mt-3 text-sm font-semibold text-go empty:hidden">{done}</p>
      {(assign.error || leave.error) && <div className="mt-3"><ProblemNotice compact problem={(assign.error ?? leave.error)!} /></div>}
      <div className="mt-4 flex flex-wrap items-end gap-2 border-t border-rule pt-4">
        {canApprove ? (
          <>
            <Field label="Mark a teacher away today"><Select value={away} onChange={(e) => setAway(e.target.value)}><option value="">Choose a teacher</option>{s.teachers.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</Select></Field>
            <Button tone="ghost" loading={leave.pending} disabled={!away} onClick={() => void leave.run(away)}>{leave.pending ? "Planning…" : "Plan cover"}</Button>
          </>
        ) : <Button tone="ghost" loading={leave.pending} onClick={() => { if (confirm("Report that you're away today? Every period you teach today will need cover.")) void leave.run(undefined); }}>{leave.pending ? "Reporting…" : "I'm away today"}</Button>}
      </div>
      {!canApprove && <p className="mt-3 text-sm text-ink-2">A coordinator approves cover plans.</p>}
    </Card>
  );
}

function CoverDesk({ s, canApprove }: { s: State; canApprove: boolean }) {
  const onLeave = s.checkins.filter((c) => c.status === "on_leave");
  const leaveSet = new Set(onLeave.map((c) => c.teacherId));
  const name = (id: string) => s.teachers.find((t) => t.id === id)?.name ?? id;
  const approved = Object.entries(s.coverApprovals);
  // Covers approved today count toward load, so one free teacher isn't handed every slot.
  const teachers = s.teachers.map((t) => ({ ...t, coverThisWeek: t.coverThisWeek + approved.filter(([, id]) => id === t.id).length }));
  // A teacher covering a period is busy then too.
  const m = useMutation(mockWrite("POST /api/cover/:id/assign", actions.approveCover));
  const withCovers = [...s.timetable, ...approved.map(([sid, tid]) => ({ ...s.timetable.find((x) => x.id === sid)!, id: `${sid}_cover`, teacherId: tid }))];
  return (
    <Card className="p-5" as="section">
      <h2 id="cover" className="scroll-mt-20 text-xl font-black">Cover desk</h2>
      {onLeave.length === 0 ? <p className="mt-2 text-ink-2">Nobody is away today.</p> : onLeave.map((c) => {
        const slots = s.timetable.filter((x) => x.teacherId === c.teacherId).sort((a, b) => a.start.localeCompare(b.start));
        const covered = slots.filter((x) => s.coverApprovals[x.id]).length;
        return (
          <div key={c.teacherId} className="mt-3">
            <p className="font-semibold">{name(c.teacherId)} reported sick at {new Date(c.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} <span className="text-sm font-normal text-ink-2">· {covered}/{slots.length} {slots.length === 1 ? "period" : "periods"} covered</span></p>
            <ol className="mt-3 space-y-3">
              {slots.map((slot) => {
                const chosen = s.coverApprovals[slot.id];
                const ranked = rankCovers(slot, teachers, withCovers, s.rooms, leaveSet).slice(0, 3);
                return (
                  <li key={slot.id} className={cx("rounded-md border-2 p-3", chosen ? "border-go bg-go-soft" : "border-pen bg-white")}>
                    <p className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="font-semibold tabular-nums">{slot.start}–{slot.end} · {s.classes.find((x) => x.id === slot.classId)?.name} {slot.subject}</span>
                      <span className="text-sm text-ink-2">{s.rooms.find((r) => r.id === slot.roomId)?.name}</span>
                    </p>
                    {chosen ? <p className="mt-1 text-sm font-semibold text-go">✓ {name(chosen)} is covering. They and the class group have been told.</p> : (
                      <ul className="mt-2 space-y-1.5">
                        {ranked.length === 0 && <li className="text-sm text-pen">Nobody is free this period. Merge with a parallel class or use a supervised study hall.</li>}
                        {ranked.map((r, i) => (
                          <li key={r.teacherId} className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-sm"><strong>{i + 1}. {name(r.teacherId)}</strong> <span className="text-ink-2">· {r.reasons.join(", ")}</span></span>
                            {canApprove && <Button tone={i === 0 ? "ink" : "ghost"} className="px-3 py-1 text-sm" loading={m.pending && m.pendingArgs?.[0] === slot.id && m.pendingArgs[1] === r.teacherId} disabled={m.pending} aria-label={`Approve ${name(r.teacherId)} to cover ${slot.start}`} onClick={() => void m.run(slot.id, r.teacherId)}>{m.pending && m.pendingArgs?.[0] === slot.id && m.pendingArgs[1] === r.teacherId ? "Approving…" : "Approve"}</Button>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ol>
          </div>
        );
      })}
      {m.error && <div className="mt-3"><ProblemNotice compact problem={m.error} /></div>}
      {!canApprove && <p className="mt-3 text-sm text-ink-2">A coordinator approves cover plans.</p>}
    </Card>
  );
}

/** One row of chips for the school day. A radio group: arrow keys move, the chosen chip stays centred. */
function DayStrip({ segs, selIdx, nowIdx, onPick }: { segs: Segment[]; selIdx: number; nowIdx: number; onPick: (i: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.querySelector(`[data-i="${selIdx}"]`)?.scrollIntoView({ inline: "center", block: "nearest" }); }, [selIdx]);
  const move = (i: number) => { const n = Math.max(0, Math.min(segs.length - 1, i)); onPick(n); (ref.current?.querySelector(`[data-i="${n}"]`) as HTMLElement | null)?.focus(); };
  const arrow = (flip: boolean) => <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={flip ? "rotate-180" : undefined}><path d="m9 5 7 7-7 7" /></svg>;
  return (
    <div className="mb-4 flex items-stretch gap-2">
      <Button tone="ghost" className="w-11 shrink-0 p-0 shadow-none" aria-label="Previous part of the day" disabled={selIdx <= 0} onClick={() => move(selIdx - 1)}>{arrow(true)}</Button>
      <div ref={ref} role="radiogroup" aria-label="Time of day" className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto py-1"
        onKeyDown={(e) => {
          const to = e.key === "ArrowRight" || e.key === "ArrowDown" ? selIdx + 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? selIdx - 1 : e.key === "Home" ? 0 : e.key === "End" ? segs.length - 1 : null;
          if (to !== null) { e.preventDefault(); move(to); }
        }}>
        {segs.map((x, i) => {
          const on = i === selIdx, now = i === nowIdx;
          return (
            <button key={x.key} type="button" role="radio" data-i={i} aria-checked={on} tabIndex={on ? 0 : -1} aria-label={`${x.name}${now ? ", now" : ""}`} onClick={() => onPick(i)}
              className={cx("shrink-0 rounded-md border-2 px-3 py-1.5 text-left", on ? "border-ink bg-ink text-bus" : now ? "border-ink bg-bus-soft" : "border-rule bg-white hover:border-ink",
                x.kind === "break" ? "min-w-20" : "min-w-28")}>
              <span className="flex items-center gap-1.5 text-sm font-bold">{x.label}{now && <span className={cx("rounded-sm px-1 font-mono text-[10px] uppercase", on ? "bg-bus text-ink" : "bg-ink text-bus")}>Now</span>}</span>
              <span className={cx("block text-xs tabular-nums", on ? "text-bus" : "text-ink-2")}>{fromMin(x.start)}–{fromMin(x.end)}</span>
            </button>
          );
        })}
      </div>
      <Button tone="ghost" className="w-11 shrink-0 p-0 shadow-none" aria-label="Next part of the day" disabled={selIdx >= segs.length - 1} onClick={() => move(selIdx + 1)}>{arrow(false)}</Button>
    </div>
  );
}

/** `embedded`: shown as a tab inside another page (Operations, Teachers), which supplies the heading. */
export function Tracker({ embedded = false }: { embedded?: boolean }) {
  const s = useStore(), now = useClock();
  const realMin = DEMO ? minuteOf(now) : schoolMinute(s.school.timezone, new Date(now));
  // Each school's duty hours come from /api/me; the server enforces the same window.
  const DAY_START = s.school.dutyStart ? toMin(s.school.dutyStart) : DEFAULT_START, DAY_END = s.school.dutyEnd ? toMin(s.school.dutyEnd) : DEFAULT_END;
  const inDay = realMin >= DAY_START && realMin <= DAY_END;
  // Demo: outside school hours, "now" is late morning so the map has people on it. Real mode shows the real clock.
  const nowMin = inDay || !DEMO ? realMin : toMin("10:40");
  // The strip: ?at=P3 picks a segment so a link opens the same view; no ?at means "now".
  const [params, setParams] = useSearchParams();
  const daySlots = (DEMO ? PERIODS : s.timetable).filter((slot) => toMin(slot.start) >= DAY_START && toMin(slot.start) <= DAY_END);
  const segs = daySegments(daySlots, DAY_START, DAY_END);
  const nowIdx = segmentAt(segs, nowMin);
  const asked = segs.findIndex((x) => x.key === params.get("at"));
  // Outside school hours, open on the first period rather than an empty map.
  const selIdx = asked >= 0 ? asked : nowIdx >= 0 ? nowIdx : segs.findIndex((x) => x.kind === "period");
  const live = asked < 0 && nowIdx >= 0;
  const view = live ? null : segs[selIdx]?.start ?? null;
  const minute = view ?? nowMin;
  const go = (i: number) => setParams((p) => { const q = new URLSearchParams(p); if (i === nowIdx || i < 0) q.delete("at"); else q.set("at", segs[i]!.key); return q; }, { replace: true });
  const [floor, setFloor] = useState(0);
  const [selected, setSelected] = useState<string>();
  const isTeacher = s.me?.role === "teacher";

  // The server answers only for times inside the duty window, so ask whenever the chosen time is inside it.
  // Outside school hours nobody's live position exists, so the map shows the planned rooms from the timetable
  // already loaded here, with no server call that could hang or fail.
  const planned = !DEMO && nowIdx < 0;
  const real = useWhereabouts(minute, view === null, s.school.timezone, s.sync.at, !planned && minute >= DAY_START && minute <= DAY_END);
  const positions = DEMO ? s.teachers.map((t) => positionAt(t.id, minute, nowMin, s.checkins, s.timetable, now))
    : planned ? s.teachers.map((t) => positionAt(t.id, minute, -1, [], s.timetable, now)) : real.positions ?? [];
  const segName = (i: number) => segs[i] ? (segs[i]!.kind === "period" ? segs[i]!.label : segs[i]!.label.toLowerCase()) : "";
  const floors = [...new Set(s.rooms.map((r) => r.floor))].sort();
  const floorRooms = s.rooms.filter((r) => r.floor === floor);
  const roomOf = (id?: string) => s.rooms.find((r) => r.id === id);
  const sel = selected ? positions.find((p) => p.teacherId === selected) : undefined;
  const selT = s.teachers.find((t) => t.id === selected);

  const buildingBoxes = s.buildings.map((b) => {
    const rs = floorRooms.filter((r) => r.buildingId === b.id);
    if (!rs.length) return null;
    const x = Math.min(...rs.map((r) => r.x)) - 10, y = Math.min(...rs.map((r) => r.y)) - 10;
    return { b, x, y, w: Math.max(...rs.map((r) => r.x + r.w)) - x + 10, h: Math.max(...rs.map((r) => r.y + r.h)) - y + 10 };
  });

  return (
    <>
      {embedded ? <h2 className="mb-4 text-2xl font-black">Where is everyone</h2> : <PageHeader kicker={`${s.school.name} · staff only`} title="Where is everyone" />}
      {!DEMO && real.error && <div className="mb-3"><ProblemNotice compact problem={real.error} /></div>}
      {DEMO && !inDay && view === null && <p className="mb-3 rounded-md border-2 border-ink bg-bus-soft p-2 text-sm">School is closed now, so live tracking is off. Showing {fromMin(nowMin)} with this morning's check-ins.</p>}

      <div className="mb-4 flex flex-wrap items-end gap-4">
        <div role="tablist" aria-label="Floor" className="flex gap-1">
          {floors.map((f) => <Button key={f} role="tab" aria-selected={floor === f} tone={floor === f ? "ink" : "ghost"} onClick={() => setFloor(f)}>{f === 0 ? "Ground" : `Floor ${f}`}</Button>)}
        </div>
        {asked >= 0 && nowIdx >= 0 && <Button tone="bus" onClick={() => go(nowIdx)}>Back to now</Button>}
      </div>
      {segs.length > 0 && <DayStrip segs={segs} selIdx={selIdx} nowIdx={nowIdx} onPick={go} />}
      {planned && segs[selIdx] && (
        <p className="mb-3 rounded-md border-2 border-ink bg-bus-soft p-2 text-sm">{realMin < DAY_START ? `Positions appear from ${fromMin(DAY_START)}. These are the planned rooms for ${segName(selIdx)}.` : `School has finished for today. These are today's planned rooms for ${segName(selIdx)}.`}</p>
      )}

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
        <Card className="overflow-hidden p-2 sm:p-3" as="div">
          {!DEMO && <p role="status" className="px-1 pb-2 text-sm text-ink-2">{planned ? `Planned rooms for ${segName(selIdx)}, ${fromMin(minute)}, from the timetable.` : !(minute >= DAY_START && minute <= DAY_END) ? `Tracking is off outside school hours. It comes back on at ${fromMin(DAY_START)} school time.` : real.positions === null ? "Loading where everyone is…" : real.positions.length === 0 ? "No teachers to show yet." : view === null ? `Showing now, ${fromMin(minute)}.` : `Showing ${fromMin(minute)}${nowIdx < 0 ? " from the timetable" : ""}.`}</p>}
          <div className="overflow-x-auto"><svg viewBox="0 0 1000 600" className="h-auto w-full min-w-[640px] lg:min-w-0" role="img" aria-labelledby="map-title">
            <title id="map-title">{`Floor plan, ${floor === 0 ? "ground floor" : `floor ${floor}`}, at ${fromMin(minute)}`}</title>
            <defs><pattern id="grid" width="20" height="20" patternUnits="userSpaceOnUse"><path d="M20 0H0V20" fill="none" stroke="#e8e2d3" strokeWidth="1" /></pattern></defs>
            <rect width="1000" height="600" fill="url(#grid)" />
            {buildingBoxes.map((bb) => bb && (
              <g key={bb.b.id}>
                <rect x={bb.x} y={bb.y} width={bb.w} height={bb.h} fill="none" stroke="var(--hp-ink)" strokeWidth="3" rx="6" />
                <text x={bb.x + 8} y={bb.y + bb.h + 18} fontFamily="IBM Plex Mono" fontSize="13" fill="var(--hp-ink-muted)">{bb.b.name.toUpperCase()}</text>
              </g>
            ))}
            {floorRooms.map((r) => {
              const here = positions.filter((p) => p.roomId === r.id);
              const cols = Math.max(1, Math.floor((r.w - 12) / 56));
              return (
                <g key={r.id}>
                  <rect x={r.x} y={r.y} width={r.w} height={r.h} fill={ROOM_FILL[r.kind]} stroke="var(--hp-ink)" strokeWidth="1.5" rx="3" />
                  <text x={r.x + 8} y={r.y + 20} fontFamily="Archivo" fontWeight="800" fontSize="17" fill="var(--hp-ink)">{r.name}</text>
                  {here.map((p, i) => {
                    const t = s.teachers.find((x) => x.id === p.teacherId)!;
                    const cx_ = r.x + 34 + (i % cols) * 56, cy_ = r.y + 60 + Math.floor(i / cols) * 56;
                    const fresh = view === null && p.source === "checkin" && p.since && now - p.since < 10 * 60_000; // only pulse when viewing now
                    return (
                      <g key={p.teacherId} role="button" tabIndex={0} aria-label={`${t.name}, ${STATUS[p.status].label}, ${r.name}, ${sourceText(p, now)}`}
                        onClick={() => setSelected(p.teacherId)} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && setSelected(p.teacherId)} className="cursor-pointer outline-none [&:focus-visible>circle:last-of-type]:stroke-sky">
                        {fresh && <circle cx={cx_} cy={cy_} r={23} fill="none" stroke="var(--hp-success)" strokeWidth="2" className="live-ring" />}
                        <Marker status={p.status} x={cx_} y={cy_} r={22} />
                        {p.source === "timetable" && <circle cx={cx_} cy={cy_} r={27} fill="none" stroke="var(--hp-ink)" strokeWidth="1.5" strokeDasharray="4 3" />}
                        {selected === p.teacherId && <circle cx={cx_} cy={cy_} r={30} fill="none" stroke="var(--hp-info)" strokeWidth="4" />}
                        <text x={cx_} y={cy_ + 6} textAnchor="middle" fontFamily="Archivo" fontWeight="800" fontSize="16" fill={STATUS[p.status].text} pointerEvents="none">{t.initials}</text>
                      </g>
                    );
                  })}
                </g>
              );
            })}
          </svg></div>
          <ul className="flex flex-wrap gap-x-4 gap-y-1 border-t border-rule px-2 pt-2 text-xs" aria-label="Legend">
            {(["in_room", "free", "on_duty", "off_campus", "on_leave"] as const).map((k) => (
              <li key={k} className="flex items-center gap-1"><svg viewBox="0 0 24 24" className="size-5" aria-hidden><Marker status={k} x={12} y={12} r={8} /></svg>{STATUS[k].label}</li>
            ))}
            <li className="flex items-center gap-1"><svg viewBox="0 0 24 24" className="size-5" aria-hidden><circle cx="12" cy="12" r="10" fill="none" stroke="var(--hp-ink)" strokeDasharray="3 3" /></svg>From timetable</li>
            <li className="flex items-center gap-1"><svg viewBox="0 0 24 24" className="size-5" aria-hidden><circle cx="12" cy="12" r="9" fill="none" stroke="var(--hp-success)" strokeWidth="2" /></svg>Checked in</li>
          </ul>
        </Card>

        <div className="space-y-4">
          {sel && selT && (
            <Card className="bg-bus-soft p-4" as="div">
              <div className="flex items-start justify-between"><h2 className="text-xl font-black">{selT.name}</h2><button type="button" className="min-h-11 px-2 text-sm underline" onClick={() => setSelected(undefined)}>Close</button></div>
              <p className="font-semibold">{STATUS[sel.status].label}{roomOf(sel.roomId) ? `, ${roomOf(sel.roomId)!.name}` : ""}</p>
              <p className="text-sm text-ink-2">{sourceText(sel, now)}</p>
              <h3 className="mt-3 text-sm font-semibold">Today</h3>
              <ol className="mt-1 space-y-0.5 text-sm">
                {s.timetable.filter((x) => x.teacherId === selT.id).sort((a, b) => a.start.localeCompare(b.start)).map((x) => (
                  <li key={x.id} className={cx("tabular-nums", toMin(x.start) <= minute && minute < toMin(x.end) && "font-bold")}>{x.start} {s.classes.find((c) => c.id === x.classId)?.name} {x.subject} · {roomOf(x.roomId)?.name}</li>
                ))}
              </ol>
            </Card>
          )}
          <Card className="p-4" as="div">
            <h2 className="mb-2 font-extrabold">Everyone at {fromMin(minute)}</h2>
            {!DEMO && !planned && !(minute >= DAY_START && minute <= DAY_END) && <p className="text-sm text-ink-2">Nobody's position is shown outside school hours.</p>}
            <ul className="divide-y divide-rule">
              {positions.map((p) => {
                const t = s.teachers.find((x) => x.id === p.teacherId)!, room = roomOf(p.roomId);
                return (
                  <li key={p.teacherId}>
                    <button onClick={() => { setSelected(p.teacherId); if (room) setFloor(room.floor); }} className="flex w-full items-center gap-3 py-1.5 text-left hover:bg-bus-soft">
                      <svg viewBox="0 0 40 40" className="size-9 shrink-0" aria-hidden><Marker status={p.status} x={20} y={20} r={13} /><text x="20" y="24.5" textAnchor="middle" fontFamily="Archivo" fontWeight="800" fontSize="12" fill={STATUS[p.status].text}>{t.initials}</text></svg>
                      <span className="min-w-0 flex-1"><span className="block truncate text-sm font-semibold">{t.name}</span><span className="block truncate text-xs text-ink-2">{STATUS[p.status].label}{room ? ` · ${room.name}${room.floor !== floor ? ` (${room.floor === 0 ? "ground" : `floor ${room.floor}`})` : ""}` : ""} · {sourceText(p, now)}</span></span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </Card>
          {isTeacher && <CheckIn s={s} />}
        </div>
      </div>
      <div className="mt-6">{DEMO ? <CoverDesk s={s} canApprove={s.me?.role === "admin" || s.me?.role === "coordinator"} /> : <CoverDeskLive s={s} canApprove={s.me?.role === "admin" || s.me?.role === "coordinator"} />}</div>
    </>
  );
}

function CheckIn({ s }: { s: State }) {
  const me = s.me!.userId;
  const [roomId, setRoomId] = useState(s.rooms.find((r) => r.kind === "staff")?.id ?? s.rooms[0]?.id ?? "");
  const [status, setStatus] = useState<TeacherStatus>("free");
  const m = useMutation(write((k, c: Parameters<typeof actions.checkin>[0]) => remote.checkin(k, { roomId: c.roomId, status: c.status }), actions.checkin));
  return (
    <Card className="p-4" as="div">
      <h2 className="font-extrabold">I'm here</h2>
      <p className="text-sm text-ink-2">Same as /here in Telegram. Only staff see this, and only during school hours.</p>
      <form className="mt-2 grid grid-cols-2 gap-2" onSubmit={(e) => { e.preventDefault(); void m.run({ teacherId: me, roomId: status === "off_campus" || status === "on_leave" || !roomId ? undefined : roomId, status, via: "web" }); }}>
        <Field label="Room"><Select value={roomId} disabled={!s.rooms.length} onChange={(e) => setRoomId(e.target.value)}>{!s.rooms.length && <option value="">No rooms set up yet</option>}{s.rooms.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</Select></Field>
        <Field label="Status"><Select value={status} onChange={(e) => setStatus(e.target.value as TeacherStatus)}>{(["in_room", "free", "on_duty", "off_campus"] as const).map((k) => <option key={k} value={k}>{STATUS[k].label}</option>)}</Select></Field>
        {m.error && <div className="col-span-2"><ProblemNotice compact problem={m.error} /></div>}
        <Button tone="bus" className="col-span-2" loading={m.pending}>{m.pending ? "Checking in…" : "Check in"}</Button>
      </form>
    </Card>
  );
}

