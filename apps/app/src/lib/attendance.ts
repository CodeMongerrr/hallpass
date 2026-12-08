// Attendance maths in one place: current value, history, percentages and who to flag.
import type { AttendanceRow, AttendanceStatus } from "../mocks/types";

/** Newest row per (subject, date): corrections win, history stays. */
export function currentByDay(rows: AttendanceRow[], subjectId: string) {
  const m = new Map<string, AttendanceRow>();
  for (const r of rows) if (r.subjectId === subjectId) { const cur = m.get(r.date); if (!cur || r.at > cur.at) m.set(r.date, r); }
  return m;
}
export const currentOn = (rows: AttendanceRow[], subjectId: string, date: string) => currentByDay(rows, subjectId).get(date);

/** Late counts as attended; leave is excused and left out of the percentage. Null when nothing was marked. */
export function percentPresent(rows: AttendanceRow[], subjectId: string, from: string, to: string): number | null {
  let attended = 0, counted = 0;
  for (const [date, r] of currentByDay(rows, subjectId)) {
    if (date < from || date > to || r.status === "leave") continue;
    counted++;
    if (r.status === "present" || r.status === "late") attended++;
  }
  return counted ? Math.round((attended / counted) * 100) : null;
}

export const FLAG_BELOW = 85; // percent over the period, the server's default (policy attendanceMinPercent)
export const FLAG_STREAK = 3; // absences in a row
/** Demo only (the server sends concerns): below 85% over the period, or absent on the last 3 marked days. */
export function flagReason(rows: AttendanceRow[], subjectId: string, from: string, to: string): string | null {
  const pct = percentPresent(rows, subjectId, from, to);
  const recent = [...currentByDay(rows, subjectId).entries()].filter(([d]) => d >= from && d <= to).sort(([a], [b]) => b.localeCompare(a)).slice(0, FLAG_STREAK);
  if (recent.length === FLAG_STREAK && recent.every(([, r]) => r.status === "absent")) return `absent ${FLAG_STREAK} days in a row`;
  if (pct !== null && pct < FLAG_BELOW) return `${pct}% attendance`;
  return null;
}

/** School days back from `to` (Mon-Sat), as YYYY-MM-DD strings, newest last. */
export function schoolDays(to: string, count: number) {
  const out: string[] = [];
  const d = new Date(`${to}T12:00:00Z`);
  while (out.length < count) { if (d.getUTCDay() !== 0) out.unshift(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() - 1); }
  return out;
}

export const STATUS_LABEL: Record<AttendanceStatus, string> = { present: "Present", absent: "Absent", late: "Late", leave: "Leave" };
