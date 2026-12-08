// #77 and #76: a safe cover plan, room changes, and what a teacher sees changed on their day.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConflictError, ForbiddenError } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import { actors, as, fixture, testDb } from "./test-db";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
const MONDAY = "2026-12-14";
const at = (hhmm: string) => new Date(`${MONDAY}T${hhmm}:00+05:30`);
let rooms: Record<string, string> = {};

beforeAll(async () => {
  env = await testDb(); db = env.db; await fixture(db);
  const admin = as(db, actors.admin);
  const b = await admin.saveBuilding({ name: "Main" });
  for (const [name, x] of [["Room 1", 0], ["Room 2", 200], ["Lab 2", 400]] as const) rooms[name] = (await admin.saveRoom({ buildingId: b.id, name, floor: 0, x, y: 0, w: 180, h: 120, kind: "classroom" })).id;
  await admin.importTimetable([
    "teacher_email,class,room,subject,weekday,start,end",
    "rao@a.test,7-B,Room 1,Maths,1,09:00,09:45",
    "rao@a.test,7-B,Room 1,Maths,1,10:30,11:15",
    "das@a.test,8-A,Lab 2,Science,1,09:00,09:45",
    "iyer@a.test,8-A,Room 2,Maths,1,08:15,09:00",
  ].join("\n"));
}, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

describe("cover plan", () => {
  it("shows a coordinator only their grades' cover", async () => {
    await as(db, actors.coord7).markTeachers({ date: MONDAY, entries: [{ teacherId: "tA", status: "leave" }] });
    expect((await as(db, actors.coord7).listCover(MONDAY)).map((c) => c.slot.start)).toEqual(["09:00", "10:30"]);
    expect(await as(db, actors.coord8).listCover(MONDAY)).toEqual([]);
  });

  it("never books one teacher into two lessons at once, even when two coordinators press at the same moment", async () => {
    await as(db, actors.coord8).markTeachers({ date: MONDAY, entries: [{ teacherId: "tA2", status: "absent" }] });
    const nine = (await as(db, actors.admin).listCover(MONDAY)).filter((c) => c.slot.start === "09:00");
    expect(nine).toHaveLength(2);
    const out = await Promise.allSettled(nine.map((c) => as(db, actors.admin).assignCover(c.id, "tA3")));
    expect(out.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const lost = out.find((x) => x.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(ConflictError);
    const assigned = (await as(db, actors.admin).listCover(MONDAY)).filter((c) => c.coverTeacherId === "tA3");
    expect(assigned).toHaveLength(1);
  });

  it("takes back only cover for lessons that haven't started when an absence is corrected", async () => {
    const admin = as(db, actors.admin);
    const later = (await admin.listCover(MONDAY)).find((c) => c.absentTeacherId === "tA" && c.slot.start === "10:30")!;
    await admin.assignCover(later.id, "tA3");
    const before = (await admin.listCover(MONDAY)).find((c) => c.absentTeacherId === "tA" && c.slot.start === "09:00")!.state; // set by the race above
    await as(db, actors.coord7, { now: () => at("10:00") }).markTeachers({ date: MONDAY, entries: [{ teacherId: "tA", status: "present", note: "came in late" }] });
    const after = (await admin.listCover(MONDAY)).filter((c) => c.absentTeacherId === "tA");
    expect(after.find((c) => c.slot.start === "10:30")!.state).toBe("cancelled"); // assigned but not started: unwound
    // 9:00 already happened: an assigned cover stays as history; an open request is simply withdrawn
    expect(after.find((c) => c.slot.start === "09:00")!.state).toBe(before === "assigned" ? "assigned" : "cancelled");
  });
});

describe("missing marks", () => {
  it("lists classes with unmarked learners, scoped, and drops a class once marked", async () => {
    expect(await as(db, actors.coord7).missingMarks(MONDAY)).toEqual([{ classId: "c7b", className: "7-B", students: 2, marked: 0 }]);
    expect((await as(db, actors.admin).missingMarks(MONDAY)).map((c) => c.classId)).toEqual(["c7b", "c8a"]);
    await as(db, actors.teacher).markStudents({ classId: "c7b", date: MONDAY, exceptions: [{ studentId: "s2", status: "absent" }] });
    expect(await as(db, actors.coord7).missingMarks(MONDAY)).toEqual([]); // marked absent is marked, not missing
    await expect(as(db, actors.student).missingMarks(MONDAY)).rejects.toThrow(ForbiddenError);
  });
});

describe("room changes and a teacher's day", () => {
  it("moves a lesson to a free room for one day, refuses a busy room and another grade", async () => {
    const slots = await db.select().from(t.timetableSlots);
    const rao930 = slots.find((s) => s.teacherId === "tA" && s.start === "10:30")!;
    const rao900 = slots.find((s) => s.teacherId === "tA" && s.start === "09:00")!;
    expect(await as(db, actors.coord7).changeRoom({ slotId: rao930.id, date: MONDAY, roomId: rooms["Lab 2"]! })).toMatchObject({ roomName: "Lab 2" });
    await expect(as(db, actors.coord7).changeRoom({ slotId: rao900.id, date: MONDAY, roomId: rooms["Lab 2"]! })).rejects.toThrow(/in use/);
    await expect(as(db, actors.coord8).changeRoom({ slotId: rao930.id, date: MONDAY, roomId: rooms["Room 2"]! })).rejects.toThrow(ForbiddenError);
  });

  it("shows each teacher the cover and rooms that changed, with when, and notes still to share", async () => {
    await db.insert(t.lessons).values({ id: "l1", schoolId: "A", classId: "c7b", slotId: "x", date: MONDAY, teacherId: "tA", status: "completed" });
    const rao = await as(db, actors.teacher).myDay(MONDAY);
    expect(rao.changes.find((c) => c.start === "10:30")).toMatchObject({ kind: "room", roomName: "Lab 2", publishedAt: expect.any(String) });
    expect(rao.notesToShare).toBe(1);
    const iyer = await as(db, { userId: "tA3", schoolId: "A", role: "teacher", classIds: ["c8a"] } as never).myDay(MONDAY);
    expect(iyer.changes).toEqual([expect.objectContaining({ kind: "covering", start: "09:00", publishedAt: expect.any(String) })]);
    expect(JSON.stringify(iyer)).not.toMatch(/Riya|Aarav/); // no learner names in a teacher's change feed
  });
});

describe("cover responses (#77)", () => {
  const TUESDAY = "2026-12-15";
  it("waits for the cover teacher, who can accept or decline; a decline reopens the lesson without offering it to them again", async () => {
    const admin = as(db, actors.admin);
    await admin.importTimetable(["teacher_email,class,room,subject,weekday,start,end", "rao@a.test,7-B,Room 1,Maths,2,09:00,09:45"].join("\n"), false).catch(() => undefined);
    await as(db, actors.coord7).markTeachers({ date: TUESDAY, entries: [{ teacherId: "tA", status: "leave" }] });
    const req = (await admin.listCover(TUESDAY)).find((c) => c.absentTeacherId === "tA")!;
    expect(req.candidates.map((c) => c.teacherId)).toContain("tA3");
    expect(await admin.assignCover(req.id, "tA3")).toMatchObject({ state: "assigned", acceptedAt: null }); // waiting for a reply
    const iyer = as(db, { userId: "tA3", schoolId: "A", role: "teacher", classIds: ["c8a"] } as never);
    expect((await iyer.myDay(TUESDAY)).changes).toEqual([expect.objectContaining({ kind: "covering", coverRequestId: req.id, accepted: false })]);
    await expect(as(db, actors.teacher8a).respondCover(req.id, { accept: true })).rejects.toThrow(ForbiddenError); // not theirs
    const declined = await iyer.respondCover(req.id, { accept: false, reason: "parent meeting" });
    expect(declined).toMatchObject({ state: "open", coverTeacherId: null });
    const again = (await admin.listCover(TUESDAY)).find((c) => c.id === req.id)!;
    expect(again.declinedBy).toEqual(["tA3"]);
    expect(again.candidates.map((c) => c.teacherId)).not.toContain("tA3");
    await expect(iyer.respondCover(req.id, { accept: true })).rejects.toThrow(ForbiddenError); // no longer theirs
  });
});

describe("roll call (#77)", () => {
  const DAY = "2026-12-16";
  it("leaves learners nobody marked as unmarked, and asks why when a saved mark changes", async () => {
    const r = as(db, actors.teacher);
    await r.markStudents({ classId: "c7b", date: DAY, only: true, exceptions: [{ studentId: "s1", status: "present" }] });
    expect(await as(db, actors.coord7).missingMarks(DAY)).toEqual([{ classId: "c7b", className: "7-B", students: 2, marked: 1 }]); // Aarav stays unmarked
    await expect(r.markStudents({ classId: "c7b", date: DAY, only: true, exceptions: [{ studentId: "s1", status: "absent" }] })).rejects.toThrow(/reason/);
    await r.markStudents({ classId: "c7b", date: DAY, only: true, exceptions: [{ studentId: "s1", status: "absent", note: "left at 9" }] });
    const rows = await as(db, actors.admin).listAttendance({ kind: "student", classId: "c7b", from: DAY, to: DAY });
    expect(rows).toEqual([expect.objectContaining({ subjectId: "s1", status: "absent", note: "left at 9", supersedesId: expect.any(String) })]);
  });
});
