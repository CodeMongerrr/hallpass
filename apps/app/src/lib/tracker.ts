// Where is each teacher at a given minute of the day? Source order (PLAN 5):
// fresh check-in -> timetable slot -> unknown. Cover ranking for the cover desk.
import type { Checkin, Room, Teacher, TeacherStatus, TimetableSlot } from "../mocks/types";

export const toMin = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return h! * 60 + m!; };
export const fromMin = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
export const minuteOf = (t: number) => { const d = new Date(t); return d.getHours() * 60 + d.getMinutes(); };

export const DAY_START = toMin("07:30"), DAY_END = toMin("15:30");
export function periodStep(starts: number[], lastEnd: number, minute: number, step: number) {
  const following = starts.findIndex((start) => start > minute);
  const current = minute >= lastEnd ? starts.length : following === -1 ? starts.length - 1 : following - 1;
  return starts[current + step];
}
const FRESH_MIN = 45; // a check-in older than this no longer beats the timetable

export type Position = {
  teacherId: string; roomId?: string; status: TeacherStatus | "unknown";
  source: "checkin" | "timetable" | "leave" | "unknown"; since?: number; until?: string; slot?: TimetableSlot;
};

export function slotAt(timetable: TimetableSlot[], teacherId: string, minute: number) {
  return timetable.find((s) => s.teacherId === teacherId && toMin(s.start) <= minute && minute < toMin(s.end));
}

/** `minute` is the time being viewed; `nowMin` is the real clock. Check-ins only count when viewing now. */
export function positionAt(teacherId: string, minute: number, nowMin: number, checkins: Checkin[], timetable: TimetableSlot[], nowTs: number): Position {
  const slot = slotAt(timetable, teacherId, minute);
  const c = checkins.find((x) => x.teacherId === teacherId);
  // Leave lasts the whole day, whatever time is viewed.
  if (c?.status === "on_leave") return { teacherId, status: "on_leave", source: "checkin", since: c.at };
  const viewingNow = Math.abs(minute - nowMin) < 5;
  if (viewingNow && c && (nowTs - c.at) / 60_000 <= FRESH_MIN) return { teacherId, roomId: c.roomId, status: c.status, source: "checkin", since: c.at, slot };
  if (slot) return { teacherId, roomId: slot.roomId, status: "in_room", source: "timetable", until: slot.end, slot };
  if (minute < DAY_START || minute > DAY_END) return { teacherId, status: "off_campus", source: "timetable" };
  return { teacherId, status: "free", source: "timetable", roomId: undefined };
}

/** Rank free teachers for a slot: same subject, same building, least cover this week (PLAN 5). */
export function rankCovers(slot: TimetableSlot, teachers: Teacher[], timetable: TimetableSlot[], rooms: Room[], onLeave: Set<string>) {
  const buildingId = rooms.find((r) => r.id === slot.roomId)?.buildingId;
  const m = toMin(slot.start);
  return teachers
    .filter((t) => t.id !== slot.teacherId && !onLeave.has(t.id) && !slotAt(timetable, t.id, m))
    .map((t) => {
      const reasons: string[] = [];
      let score = 0;
      if (slot.subject && t.subjects.includes(slot.subject)) { score += 3; reasons.push(`teaches ${slot.subject}`); }
      if (t.buildingId === buildingId) { score += 2; reasons.push("same block"); }
      score -= t.coverThisWeek;
      reasons.push(t.coverThisWeek === 0 ? "no cover this week" : `${t.coverThisWeek} cover${t.coverThisWeek > 1 ? "s" : ""} this week`);
      return { teacherId: t.id, score, reasons };
    })
    .sort((a, b) => b.score - a.score);
}

export function ago(ts: number, now = Date.now()) {
  const m = Math.round((now - ts) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

// The school's clock, not the viewer's: a coordinator travelling, or a server in UTC, still sees school time.
function partsIn(tz: string, d: Date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
  return { y: +p.year!, mo: +p.month!, d: +p.day!, h: +p.hour!, mi: +p.minute! };
}
/** Minute of the day (0-1439) at the school right now. */
export const schoolMinute = (tz: string, now = new Date()) => { const p = partsIn(tz, now); return p.h * 60 + p.mi; };
/** Today's date at the school, YYYY-MM-DD. */
export const schoolDate = (tz: string, now = new Date()) => { const p = partsIn(tz, now); return `${p.y}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`; };
/** The instant when the school's clock reads `minute` today. */
export function atSchoolMinute(tz: string, minute: number, now = new Date()) {
  const p = partsIn(tz, now);
  const wall = Date.UTC(p.y, p.mo - 1, p.d, Math.floor(minute / 60), minute % 60); // the wall time, read as if UTC
  const offsetAt = (t: number) => { const q = partsIn(tz, new Date(t)); return Date.UTC(q.y, q.mo - 1, q.d, q.h, q.mi) - Math.floor(t / 60_000) * 60_000; };
  // The offset can differ between now and the target minute on a clock-change day, so measure it twice.
  const first = wall - offsetAt(now.getTime());
  return new Date(wall - offsetAt(first));
}
