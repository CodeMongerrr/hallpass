// Owner: Backend. Pure tracker logic: no I/O, so it is cheap to test. repo.ts feeds it rows.
import type { CoverCandidate, TeacherStatus, Whereabouts } from "./types";

export type Slot = { id: string; teacherId: string; classId: string | null; roomId: string; subject: string | null; weekday: number; start: string; end: string };
export type Checkin = { roomId: string | null; status: "in_room" | "free" | "on_duty" | "off_campus" | "on_leave"; at: Date; expiresAt: Date };

export const CHECKIN_TTL_MS = 90 * 60_000;

// Wall-clock parts of an instant in the school's timezone.
export function localParts(at: Date, tz: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(at).map((x) => [x.type, x.value]),
  );
  const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday!) + 1;
  return { date: `${p.year}-${p.month}-${p.day}`, weekday, hhmm: `${p.hour}:${p.minute}` };
}

// A deadline with a date and no time means the end of that day at the school, not midnight UTC.
export function endOfDay(due: string, tz: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return due;
  const t = Date.parse(`${due}T23:59:00Z`), p = localParts(new Date(t), tz);
  return new Date(2 * t - Date.parse(`${p.date}T${p.hhmm}:00Z`)).toISOString();
}

// 1 = Monday for a YYYY-MM-DD date.
export const weekdayOf = (date: string) => ((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;

// Monday..Sunday bounds (YYYY-MM-DD, inclusive) of the week holding `date`.
export function weekOf(date: string): [string, string] {
  const d = new Date(`${date}T00:00:00Z`);
  const mon = new Date(d.getTime() - (weekdayOf(date) - 1) * 86_400_000);
  const sun = new Date(mon.getTime() + 6 * 86_400_000);
  return [mon.toISOString().slice(0, 10), sun.toISOString().slice(0, 10)];
}

const inSlot = (s: Slot, hhmm: string) => s.start <= hhmm && hhmm < s.end;

// Position source, in order: declared leave, fresh check-in, timetable (own slots plus cover duties), unknown.
export function whereIs(input: {
  teacher: { id: string; name: string };
  at: Date; tz: string;
  checkin: Checkin | null; // latest, may be stale
  slots: Slot[]; // this teacher's slots, any weekday
  coverSlots: Slot[]; // slots this teacher covers on this date
  onLeave: boolean; // a cover request exists for this teacher on this date
  buildingOfRoom: (roomId: string) => string | null;
}): Whereabouts {
  const { teacher, at, tz, checkin } = input;
  const { weekday, hhmm } = localParts(at, tz);
  const today = [...input.slots.filter((s) => s.weekday === weekday), ...input.coverSlots];
  const current = today.find((s) => inSlot(s, hhmm)) ?? null;
  const base = { teacherId: teacher.id, name: teacher.name };
  const at_ = (status: TeacherStatus, roomId: string | null, source: Whereabouts["source"], extra: Partial<Whereabouts> = {}): Whereabouts => ({
    ...base, status, roomId, buildingId: roomId ? input.buildingOfRoom(roomId) : null, source,
    ageMinutes: null, until: null, subject: null, classId: null, ...extra,
  });

  if (input.onLeave) return at_("on_leave", null, "leave");
  if (checkin && checkin.at <= at && at < checkin.expiresAt) {
    const age = Math.round((at.getTime() - checkin.at.getTime()) / 60_000);
    const status: TeacherStatus = checkin.status === "in_room" ? (current ? "in_class" : "free") : checkin.status === "free" ? "free" : checkin.status;
    return at_(status, checkin.roomId, "checkin", { ageMinutes: age, until: current?.end ?? null, subject: current?.subject ?? null, classId: current?.classId ?? null });
  }
  if (current) return at_("in_class", current.roomId, "timetable", { until: current.end, subject: current.subject, classId: current.classId });
  // Between the first and last period of the day with nothing scheduled: free, per timetable.
  if (today.length && today.some((s) => s.start <= hhmm) && today.some((s) => hhmm < s.end)) {
    const nextStart = today.filter((s) => s.start > hhmm).map((s) => s.start).sort()[0] ?? null;
    return at_("free", null, "timetable", { until: nextStart });
  }
  return at_("unknown", null, "unknown");
}

// Rank free teachers for one slot: same subject, then same building, then least cover this week, then name.
export function rankCover(input: {
  slot: Slot; // the slot needing cover
  teachers: { id: string; name: string; subjects: string[] }[];
  busy: Set<string>; // teachers teaching, covering or on leave in that slot
  buildingNear: (teacherId: string) => string | null; // where the teacher is around that time
  slotBuilding: string | null;
  coversThisWeek: Map<string, number>;
}): CoverCandidate[] {
  const subj = input.slot.subject?.toLowerCase() ?? null;
  return input.teachers
    .filter((t) => t.id !== input.slot.teacherId && !input.busy.has(t.id))
    .map((t) => ({
      teacherId: t.id, name: t.name,
      sameSubject: !!subj && t.subjects.some((s) => s.toLowerCase() === subj),
      sameBuilding: !!input.slotBuilding && input.buildingNear(t.id) === input.slotBuilding,
      coversThisWeek: input.coversThisWeek.get(t.id) ?? 0,
    }))
    .sort((a, b) => Number(b.sameSubject) - Number(a.sameSubject) || Number(b.sameBuilding) - Number(a.sameBuilding)
      || a.coversThisWeek - b.coversThisWeek || a.name.localeCompare(b.name));
}

// Building a teacher is in or near around `time` on `weekday`: the slot that ends closest before it, else the first that day.
export function buildingNear(slots: Slot[], weekday: number, time: string, buildingOfRoom: (roomId: string) => string | null) {
  const day = slots.filter((s) => s.weekday === weekday).sort((a, b) => a.start.localeCompare(b.start));
  const before = day.filter((s) => s.end <= time).at(-1) ?? day.find((s) => inSlot(s, time)) ?? day[0];
  return before ? buildingOfRoom(before.roomId) : null;
}

export type TimetableRow = { line: number; teacherEmail: string; className: string | null; roomName: string; subject: string | null; weekday: number; start: string; end: string };

// shortcut: plain comma split, no quoted fields; upgrade to a CSV parser if names ever contain commas.
export function parseTimetableCsv(csv: string): { rows: TimetableRow[]; errors: { line: number; message: string }[] } {
  const lines = csv.replace(/\r/g, "").split("\n");
  const header = lines[0]?.split(",").map((h) => h.trim().toLowerCase()) ?? [];
  const want = ["teacher_email", "class", "room", "subject", "weekday", "start", "end"];
  const missing = want.filter((w) => !header.includes(w));
  if (missing.length) return { rows: [], errors: [{ line: 1, message: `missing columns: ${missing.join(", ")}` }] };
  const col = (cells: string[], name: string) => cells[header.indexOf(name)]?.trim() ?? "";
  const rows: TimetableRow[] = [];
  const errors: { line: number; message: string }[] = [];
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  lines.slice(1).forEach((raw, i) => {
    const line = i + 2;
    if (!raw.trim()) return;
    const c = raw.split(",");
    const row = {
      line, teacherEmail: col(c, "teacher_email").toLowerCase(), className: col(c, "class") || null, roomName: col(c, "room"),
      subject: col(c, "subject") || null, weekday: Number(col(c, "weekday")), start: col(c, "start"), end: col(c, "end"),
    };
    if (!row.teacherEmail || !row.roomName) errors.push({ line, message: "teacher_email and room are required" });
    else if (!Number.isInteger(row.weekday) || row.weekday < 1 || row.weekday > 7) errors.push({ line, message: "weekday must be 1..7" });
    else if (!time.test(row.start) || !time.test(row.end) || row.start >= row.end) errors.push({ line, message: "start and end must be HH:MM with start < end" });
    else rows.push(row);
  });
  return { rows, errors };
}
