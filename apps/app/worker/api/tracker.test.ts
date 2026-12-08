import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConflictError, ForbiddenError } from "@hallpass/core";
import type { DB } from "@hallpass/db";
import { actors, as, fixture, testDb } from "./test-db";
import { localParts, parseTimetableCsv, rankCover, weekOf, weekdayOf, whereIs, type Slot } from "./tracker";

const TZ = "Asia/Kolkata";
// Monday 7 Dec 2026, 10:00 IST
const MON_10 = new Date("2026-12-07T04:30:00Z");
const slot = (o: Partial<Slot>): Slot => ({ id: "x", teacherId: "t1", classId: "c", roomId: "r1", subject: "Maths", weekday: 1, start: "09:00", end: "09:45", ...o });
const base = { teacher: { id: "t1", name: "Ms Rao" }, at: MON_10, tz: TZ, checkin: null, slots: [], coverSlots: [], onLeave: false, buildingOfRoom: () => "b1" };

describe("time helpers", () => {
  it("reads wall-clock parts in the school timezone", () => {
    expect(localParts(MON_10, TZ)).toEqual({ date: "2026-12-07", weekday: 1, hhmm: "10:00" });
    expect(localParts(new Date("2026-12-07T19:00:00Z"), TZ)).toMatchObject({ date: "2026-12-08", weekday: 2, hhmm: "00:30" });
    expect(weekdayOf("2026-12-13")).toBe(7);
    expect(weekOf("2026-12-10")).toEqual(["2026-12-07", "2026-12-13"]);
  });
});

describe("whereIs", () => {
  it("uses the timetable slot when there is no check-in", () => {
    const w = whereIs({ ...base, slots: [slot({ start: "09:45", end: "10:30", roomId: "lab2" })] });
    expect(w).toMatchObject({ status: "in_class", roomId: "lab2", source: "timetable", until: "10:30", ageMinutes: null });
  });
  it("prefers a fresh check-in and reports its age", () => {
    const w = whereIs({ ...base, slots: [slot({ start: "09:45", end: "10:30" })], checkin: { roomId: "staff", status: "free", at: new Date(MON_10.getTime() - 4 * 60_000), expiresAt: new Date(MON_10.getTime() + 60 * 60_000) } });
    expect(w).toMatchObject({ status: "free", roomId: "staff", source: "checkin", ageMinutes: 4 });
  });
  it("ignores a stale check-in", () => {
    const w = whereIs({ ...base, slots: [slot({ start: "09:45", end: "10:30" })], checkin: { roomId: "staff", status: "free", at: new Date(MON_10.getTime() - 3 * 3600_000), expiresAt: new Date(MON_10.getTime() - 1) } });
    expect(w.source).toBe("timetable");
  });
  it("is free between periods, unknown outside the day, on leave when leave is declared", () => {
    const day = [slot({ start: "09:00", end: "09:45" }), slot({ start: "11:00", end: "11:45" })];
    expect(whereIs({ ...base, slots: day })).toMatchObject({ status: "free", source: "timetable", until: "11:00" });
    expect(whereIs({ ...base, slots: day, at: new Date("2026-12-07T14:00:00Z") })).toMatchObject({ status: "unknown", source: "unknown" });
    expect(whereIs({ ...base, slots: day, onLeave: true })).toMatchObject({ status: "on_leave", source: "leave" });
  });
  it("counts cover duties as teaching", () => {
    expect(whereIs({ ...base, coverSlots: [slot({ teacherId: "other", start: "09:45", end: "10:30", roomId: "r7" })] })).toMatchObject({ status: "in_class", roomId: "r7" });
  });
});

describe("rankCover", () => {
  it("orders by same subject, same building, then least cover this week", () => {
    const out = rankCover({
      slot: slot({ teacherId: "absent", subject: "Maths", roomId: "r1" }),
      teachers: [
        { id: "absent", name: "Absent", subjects: ["Maths"] },
        { id: "a", name: "A", subjects: ["Science"] },
        { id: "b", name: "B", subjects: ["maths"] },
        { id: "c", name: "C", subjects: ["Maths"] },
        { id: "busy", name: "Busy", subjects: ["Maths"] },
      ],
      busy: new Set(["busy"]),
      buildingNear: (id) => (id === "c" ? "b1" : "b2"),
      slotBuilding: "b1",
      coversThisWeek: new Map([["c", 3]]),
    });
    expect(out.map((x) => x.teacherId)).toEqual(["c", "b", "a"]);
    expect(out[0]).toMatchObject({ sameSubject: true, sameBuilding: true, coversThisWeek: 3 });
  });
});

describe("parseTimetableCsv", () => {
  it("reports bad rows by line and keeps good ones", () => {
    const r = parseTimetableCsv("teacher_email,class,room,subject,weekday,start,end\nrao@a.test,7-B,Room 1,Maths,1,09:00,09:45\nrao@a.test,7-B,Room 1,Maths,8,09:00,09:45\nrao@a.test,,Room 1,,2,10:00,09:00\n");
    expect(r.rows).toHaveLength(1);
    expect(r.errors.map((e) => e.line)).toEqual([3, 4]);
    expect(parseTimetableCsv("a,b\n1,2").errors[0]!.message).toMatch(/missing columns/);
  });
});

describe("tracker through the repo", () => {
  let env: Awaited<ReturnType<typeof testDb>>;
  let db: DB;
  const at = (hhmm: string, date = "2026-12-07") => new Date(`${date}T${hhmm}:00+05:30`);
  beforeAll(async () => {
    env = await testDb(); db = env.db; await fixture(db);
    const admin = as(db, actors.admin);
    const b1 = await admin.saveBuilding({ name: "Main" });
    const b2 = await admin.saveBuilding({ name: "Science block" });
    for (const [name, b, x] of [["Room 1", b1.id, 0], ["Room 2", b1.id, 200], ["Lab 2", b2.id, 400], ["Staff room", b1.id, 600]] as const) {
      await admin.saveRoom({ buildingId: b, name, floor: 0, x, y: 0, w: 180, h: 120, kind: name === "Lab 2" ? "lab" : name === "Staff room" ? "staff" : "classroom" });
    }
    const r = await admin.importTimetable([
      "teacher_email,class,room,subject,weekday,start,end",
      "rao@a.test,7-B,Room 1,Maths,1,09:00,09:45",
      "rao@a.test,7-B,Room 1,Maths,1,10:30,11:15",
      "das@a.test,8-A,Lab 2,Science,1,09:00,09:45",
      "iyer@a.test,8-A,Room 2,Maths,1,08:15,09:00",
      "iyer@a.test,8-A,Room 2,Maths,1,11:15,12:00",
    ].join("\n"));
    expect(r).toEqual({ imported: 5, errors: [] });
  });
  afterAll(async () => { await env.mf.dispose(); });

  it("rejects the whole import when any row is bad, and only admins import", async () => {
    expect((await as(db, actors.admin).importTimetable("teacher_email,class,room,subject,weekday,start,end\nnobody@a.test,7-B,Room 1,Maths,1,09:00,09:45")).errors[0]!.message).toMatch(/unknown teacher/);
    await expect(as(db, actors.teacher).importTimetable("x")).rejects.toThrow(ForbiddenError);
  });

  it("places teachers by timetable and by check-in", async () => {
    const t = as(db, actors.teacher, { now: () => at("09:20") });
    expect(await t.whereIs("tA", at("09:20"))).toMatchObject({ status: "in_class", source: "timetable", until: "09:45" });
    const lab = (await t.listRooms()).find((x) => x.name === "Lab 2")!;
    await t.checkin({ roomId: lab.id, status: "in_room" });
    expect(await t.whereIs("tA", at("09:30"))).toMatchObject({ roomId: lab.id, source: "checkin", ageMinutes: 10 });
    expect(await t.whereIs("tA", at("10:55"))).toMatchObject({ source: "timetable", status: "in_class" }); // check-in expired after 90 min
    await expect(as(db, actors.admin).checkin({ status: "free" })).rejects.toThrow(ForbiddenError);
  });

  it("lists who is free now", async () => {
    const free = (await as(db, actors.admin).freeNow(at("10:00"))).map((w) => w.teacherId);
    expect(free).toEqual(expect.arrayContaining(["tA", "tA3"]));
    expect(free).not.toContain("tB");
  });

  it("raises cover for each slot of a leave day, ranks candidates, and assigns", async () => {
    const covers = await as(db, actors.teacher).requestLeave({ date: "2026-12-07" });
    expect(covers.map((c) => c.slot.start)).toEqual(["09:00", "10:30"]);
    const first = covers[0]!;
    // Das teaches 09:00-09:45 so is busy; Iyer teaches Maths and is free then.
    expect(first.candidates.map((c) => c.teacherId)).toEqual(["tA3"]);
    expect(first.candidates[0]).toMatchObject({ sameSubject: true });
    await expect(as(db, actors.teacher).assignCover(first.id, "tA3")).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.admin).assignCover(first.id, "tA2")).rejects.toThrow(ConflictError);
    expect(await as(db, actors.admin).assignCover(first.id, "tA3")).toMatchObject({ state: "assigned", coverTeacherId: "tA3" });
    expect(await as(db, actors.admin).whereIs("tA", at("09:10"))).toMatchObject({ status: "on_leave" });
    expect(await as(db, actors.admin).whereIs("tA3", at("09:10"))).toMatchObject({ status: "in_class", source: "timetable" });
    const second = (await as(db, actors.admin).listCover("2026-12-07")).find((c) => c.slot.start === "10:30")!;
    expect(second.candidates.find((c) => c.teacherId === "tA3")!.coversThisWeek).toBe(1);
  });
});
