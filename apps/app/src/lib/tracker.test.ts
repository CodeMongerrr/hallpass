import { describe, expect, it } from "vitest";
import { dayAround, daySegments, positionAt, rankCovers, segmentAt, toMin } from "./tracker";
import { backoff } from "./live";
import type { Room, Teacher, TimetableSlot } from "../mocks/types";

const slot = (teacherId: string, start: string, end: string, subject = "Maths", roomId = "r1"): TimetableSlot =>
  ({ id: `${teacherId}${start}`, teacherId, roomId, subject, weekday: 1, start, end });
const tt = [slot("a", "09:00", "09:45"), slot("b", "09:00", "09:45", "English")];
const now = new Date(2026, 11, 8, 9, 10).getTime();

describe("the day strip", () => {
  const slots = [["09:00", "09:45"], ["09:00", "09:45"], ["09:45", "10:30"], ["10:45", "11:30"], ["12:30", "13:15"]].map(([start, end]) => ({ start: start!, end: end! }));
  const segs = daySegments(slots, toMin("07:30"), toMin("15:30"));
  it("lays out before school, periods, breaks and after school in order", () => {
    expect(segs.map((x) => x.key)).toEqual(["before", "P1", "P2", "B1", "P3", "B2", "P4", "after"]);
    expect(segs.find((x) => x.key === "P3")!.name).toBe("Period 3, 10:45 to 11:30");
    expect(segs.find((x) => x.key === "B1")!.name).toBe("Break, 10:30 to 10:45");
  });
  it("finds the segment for a minute and nothing outside the day", () => {
    expect(segs[segmentAt(segs, toMin("09:10"))]!.key).toBe("P1");
    expect(segs[segmentAt(segs, toMin("10:35"))]!.key).toBe("B1");
    expect(segs[segmentAt(segs, toMin("08:00"))]!.key).toBe("before");
    expect(segs[segmentAt(segs, toMin("15:30"))]!.key).toBe("after");
    expect(segmentAt(segs, toMin("00:17"))).toBe(-1);
    expect(segmentAt(segs, toMin("18:00"))).toBe(-1);
  });
  it("is empty with no timetable", () => expect(daySegments([], toMin("07:30"), toMin("15:30"))).toEqual([]));
});

describe("positionAt", () => {
  it("prefers a fresh check-in when viewing now", () => {
    const p = positionAt("a", toMin("09:10"), toMin("09:10"), [{ teacherId: "a", roomId: "r9", status: "free", at: now - 4 * 60_000, via: "telegram" }], tt, now);
    expect(p).toMatchObject({ source: "checkin", roomId: "r9" });
  });
  it("falls back to the timetable when the check-in is stale or the view is another time", () => {
    const stale = [{ teacherId: "a", roomId: "r9", status: "free" as const, at: now - 90 * 60_000, via: "web" as const }];
    expect(positionAt("a", toMin("09:10"), toMin("09:10"), stale, tt, now)).toMatchObject({ source: "timetable", roomId: "r1", until: "09:45" });
    expect(positionAt("a", toMin("12:00"), toMin("09:10"), stale, tt, now)).toMatchObject({ status: "free" });
  });
  it("keeps leave all day", () => {
    expect(positionAt("a", toMin("13:00"), toMin("09:10"), [{ teacherId: "a", status: "on_leave", at: now, via: "telegram" }], tt, now).status).toBe("on_leave");
  });
});

describe("rankCovers", () => {
  const rooms: Room[] = [{ id: "r1", buildingId: "main", name: "7-B", floor: 0, x: 0, y: 0, w: 1, h: 1, kind: "classroom" }];
  const t = (id: string, subjects: string[], buildingId: string, coverThisWeek: number): Teacher => ({ id, name: id, initials: id, subjects, buildingId, coverThisWeek });
  it("skips busy and absent teachers and ranks subject, block, then load", () => {
    const teachers = [t("a", ["Maths"], "main", 0), t("b", ["Maths"], "main", 0), t("c", ["Maths"], "lab", 0), t("d", ["Art"], "main", 0), t("e", ["Maths"], "main", 2), t("f", ["Maths"], "main", 0)];
    const ranked = rankCovers(tt[0]!, teachers, tt, rooms, new Set(["f"])).map((r) => r.teacherId);
    expect(ranked).toEqual(["c", "e", "d"]); // c: subject 3; e: subject 3 + block 2 - load 2; d: block 2
    expect(ranked).not.toContain("b"); // teaching at that time
    expect(ranked).not.toContain("f"); // on leave
  });
});

describe("backoff", () => {
  it("doubles and caps at 30s", () => {
    expect(backoff(0, 0.5)).toBe(1000);
    expect(backoff(3, 0.5)).toBe(8000);
    expect(backoff(10, 0.5)).toBe(30_000);
  });
});

import { atSchoolMinute, schoolDate, schoolMinute } from "./tracker";
describe("school clock", () => {
  const utc = new Date("2026-12-08T06:47:30Z"); // 12:17 in Kolkata (UTC+5:30)
  it("reads the school's minute and date, not the machine's", () => {
    expect(schoolMinute("Asia/Kolkata", utc)).toBe(12 * 60 + 17);
    expect(schoolDate("Asia/Kolkata", new Date("2026-12-08T20:00:00Z"))).toBe("2026-12-09");
  });
  it("turns a school minute into the right instant", () => {
    expect(atSchoolMinute("Asia/Kolkata", 9 * 60 + 40, utc).toISOString()).toBe("2026-12-08T04:10:00.000Z");
    expect(atSchoolMinute("Europe/London", 9 * 60, utc).toISOString()).toBe("2026-12-08T09:00:00.000Z");
  });
});

describe("school clock on clock-change days", () => {
  it("uses the offset at the target minute, not at now", () => {
    // Europe/London: clocks go forward at 01:00 UTC on 29 Mar 2026 and back at 01:00 UTC on 25 Oct 2026.
    expect(atSchoolMinute("Europe/London", 9 * 60, new Date("2026-03-29T00:30:00Z")).toISOString()).toBe("2026-03-29T08:00:00.000Z");
    expect(atSchoolMinute("Europe/London", 9 * 60, new Date("2026-10-25T00:30:00Z")).toISOString()).toBe("2026-10-25T09:00:00.000Z");
    expect(atSchoolMinute("Asia/Kathmandu", 10 * 60, new Date("2026-12-08T06:00:00Z")).toISOString()).toBe("2026-12-08T04:15:00.000Z");
  });
});

describe("a teacher's day", () => {
  const slots = [{ start: "10:45", end: "11:30" }, { start: "09:00", end: "09:45" }];
  it("finds now and next, in a gap, and after the last period", () => {
    expect(dayAround(slots, toMin("09:10"))).toMatchObject({ now: { start: "09:00" }, next: { start: "10:45" }, done: false });
    expect(dayAround(slots, toMin("10:00"))).toMatchObject({ now: undefined, next: { start: "10:45" } });
    expect(dayAround(slots, toMin("12:00"))).toMatchObject({ now: undefined, next: undefined, done: true });
    expect(dayAround([], toMin("10:00")).done).toBe(false);
  });
});
