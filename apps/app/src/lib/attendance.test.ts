import { describe, expect, it } from "vitest";
import { currentOn, flagReason, percentPresent, schoolDays } from "./attendance";
import type { AttendanceRow, AttendanceStatus } from "../mocks/types";

let n = 0;
const row = (date: string, status: AttendanceStatus, createdAt = ++n, subjectId = "s1"): AttendanceRow =>
  ({ id: `r${n}`, subjectKind: "student", subjectId, subjectName: "S", classId: null, date, status, note: null, markedBy: "t", source: "web", at: new Date(createdAt).toISOString(), supersedesId: null });

describe("attendance", () => {
  it("takes the newest row for a day, so a correction wins", () => {
    const rows = [row("2026-12-07", "absent", 1), row("2026-12-07", "present", 5), row("2026-12-07", "late", 3)];
    expect(currentOn(rows, "s1", "2026-12-07")?.status).toBe("present");
  });
  it("counts late as attended and leaves leave out of the percentage", () => {
    const rows = [row("2026-12-01", "present"), row("2026-12-02", "late"), row("2026-12-03", "absent"), row("2026-12-04", "leave")];
    expect(percentPresent(rows, "s1", "2026-12-01", "2026-12-31")).toBe(67);
    expect(percentPresent(rows, "s2", "2026-12-01", "2026-12-31")).toBeNull();
  });
  it("flags three absences in a row before a low percentage", () => {
    const rows = [row("2026-12-01", "present"), row("2026-12-02", "absent"), row("2026-12-03", "absent"), row("2026-12-04", "absent")];
    expect(flagReason(rows, "s1", "2026-12-01", "2026-12-31")).toBe("absent 3 days in a row");
    const low = [row("2026-12-01", "present"), row("2026-12-02", "absent"), row("2026-12-03", "present"), row("2026-12-04", "absent"), row("2026-12-05", "present")];
    expect(flagReason(low, "s1", "2026-12-01", "2026-12-31")).toBe("60% attendance");
    expect(flagReason([row("2026-12-01", "present")], "s1", "2026-12-01", "2026-12-31")).toBeNull();
  });
  it("lists school days without Sundays", () => {
    expect(schoolDays("2026-12-08", 3)).toEqual(["2026-12-05", "2026-12-07", "2026-12-08"]); // Sat, Mon, Tue
  });
});
