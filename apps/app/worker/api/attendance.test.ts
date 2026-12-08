import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ConflictError, ForbiddenError, ValidationError } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import { actors, as, fixture, testDb } from "./test-db";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
beforeAll(async () => {
  env = await testDb(); db = env.db; await fixture(db);
  // Rooms and a Monday timetable, so teacher absence has slots to cover.
  const admin = as(db, actors.admin);
  const b = await admin.saveBuilding({ name: "Main" });
  await admin.saveRoom({ buildingId: b.id, name: "Room 1", floor: 0, x: 0, y: 0, w: 100, h: 100, kind: "classroom" });
  await admin.saveRoom({ buildingId: b.id, name: "Lab 2", floor: 0, x: 200, y: 0, w: 100, h: 100, kind: "lab" });
  await admin.importTimetable(["teacher_email,class,room,subject,weekday,start,end",
    "rao@a.test,7-B,Room 1,Maths,1,09:00,09:45", "das@a.test,8-A,Lab 2,Science,1,09:00,09:45", "das@a.test,8-A,Lab 2,Science,1,10:00,10:45"].join("\n"));
}, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

const days = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"];
const current = async (subjectId: string, date: string) =>
  (await as(db, actors.admin).listAttendance({ kind: "student", studentId: subjectId, from: date, to: date }))[0];

describe("student attendance", () => {
  it("marks a class present with exceptions, writes only changes, and keeps corrections append-only", async () => {
    const r = as(db, actors.teacher);
    expect(await r.markStudents({ classId: "c7b", date: "2026-11-30", exceptions: [{ studentId: "s2", status: "absent" }] })).toMatchObject({ written: 2, unchanged: 0 });
    expect(await r.markStudents({ classId: "c7b", date: "2026-11-30", exceptions: [{ studentId: "s2", status: "absent" }] })).toMatchObject({ written: 0, unchanged: 2 });
    const first = (await current("s2", "2026-11-30"))!;
    expect(first.status).toBe("absent");
    await r.markStudents({ classId: "c7b", date: "2026-11-30", exceptions: [{ studentId: "s2", status: "late", note: "bus" }] });
    const fixed = (await current("s2", "2026-11-30"))!;
    expect(fixed).toMatchObject({ status: "late", note: "bus", supersedesId: first.id });
    const all = await db.select().from(t.attendance).where(and(eq(t.attendance.subjectId, "s2"), eq(t.attendance.date, "2026-11-30")));
    expect(all).toHaveLength(2); // the old row is kept
    const audits = await db.select().from(t.auditEvents).where(eq(t.auditEvents.action, "attendance.student.mark"));
    expect(audits.at(-1)!.detail).toMatchObject({ date: "2026-11-30", written: 1, corrected: 1 });
    expect(JSON.stringify(audits.map((a) => a.detail))).not.toMatch(/Riya|Aarav|bus/);
  });

  it("denies marking outside your class, by students, and for a student from another class", async () => {
    await expect(as(db, actors.teacher8a).markStudents({ classId: "c7b", date: "2026-11-30" })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.student).markStudents({ classId: "c7b", date: "2026-11-30" })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.coord7).markStudents({ classId: "c7b", date: "2026-11-30" })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.teacher).markStudents({ classId: "c7b", date: "2026-11-30", exceptions: [{ studentId: "s3", status: "absent" }] })).rejects.toThrow(ValidationError);
    await expect(as(db, actors.teacher).markStudents({ classId: "c7b", date: "2026-13-40" })).rejects.toThrow(ValidationError);
    const denied = await db.select().from(t.auditEvents).where(and(eq(t.auditEvents.action, "attendance.student.mark"), eq(t.auditEvents.outcome, "denied")));
    expect(denied.map((d) => d.actorId).sort()).toEqual(["crd7", "tA2", "u1"]);
  });

  it("shows each role only what it may see", async () => {
    const q = { kind: "student" as const, from: "2026-11-30", to: "2026-11-30" };
    expect((await as(db, actors.student).listAttendance(q)).map((x) => x.subjectId)).toEqual(["s1"]);
    expect((await as(db, actors.guardian).listAttendance(q)).map((x) => x.subjectId)).toEqual(["s1"]);
    await expect(as(db, actors.guardian).listAttendance({ ...q, studentId: "s2" })).rejects.toThrow(ForbiddenError);
    expect((await as(db, actors.coord7).listAttendance(q)).map((x) => x.subjectId).sort()).toEqual(["s1", "s2"]);
    await expect(as(db, actors.coord7).listAttendance({ ...q, classId: "c8a" })).rejects.toThrow(ForbiddenError);
    expect(await as(db, actors.coord8).listAttendance(q)).toEqual([]);
    expect(await as(db, actors.teacherB).listAttendance(q)).toEqual([]); // another school
    expect((await as(db, actors.admin).listAttendance({ ...q, gradeId: "gA7" })).length).toBe(2);
    expect(await as(db, actors.admin).listAttendance({ ...q, gradeId: "gA8" })).toEqual([]);
  });

  it("works out percentages and concerns from policy", async () => {
    const r = as(db, actors.teacher);
    for (const [i, d] of days.entries()) await r.markStudents({ classId: "c7b", date: d, exceptions: [{ studentId: "s2", status: i === 0 ? "present" : "absent" }, ...(i === 3 ? [{ studentId: "s1", status: "late" as const }] : [])] });
    const sum = await as(db, actors.admin).attendanceSummary({ kind: "student", classId: "c7b", from: days[0], to: days[3] });
    expect(sum.find((x) => x.subjectId === "s1")).toMatchObject({ days: 4, present: 3, late: 1, percent: 100 });
    expect(sum.find((x) => x.subjectId === "s2")).toMatchObject({ days: 4, present: 1, absent: 3, percent: 25 });
    const concerns = await as(db, actors.teacher).attendanceConcerns({ kind: "student", classId: "c7b", date: days[3] });
    expect(concerns).toEqual([expect.objectContaining({ subjectId: "s2", reasons: ["low_percent", "absent_streak"], streak: 3 })]);
    await expect(as(db, actors.teacher8a).attendanceConcerns({ kind: "student", classId: "c7b" })).rejects.toThrow(ForbiddenError);
  });

  it("never leaves two current rows for one student and day, even when marks race", async () => {
    const r = as(db, actors.teacher);
    const out = await Promise.allSettled([1, 2, 3].map(() => r.markStudents({ classId: "c7b", date: "2026-12-05" })));
    for (const x of out) if (x.status === "rejected") expect(x.reason).toBeInstanceOf(ConflictError);
    const rows = await as(db, actors.admin).listAttendance({ kind: "student", classId: "c7b", from: "2026-12-05", to: "2026-12-05" });
    expect(rows.map((x) => x.subjectId).sort()).toEqual(["s1", "s2"]);
  });
});

describe("teacher attendance", () => {
  const monday = "2026-12-14";
  it("lets a coordinator mark their own teachers only, and opens cover for an absence", async () => {
    await expect(as(db, actors.coord7).markTeachers({ date: monday, entries: [{ teacherId: "tA2", status: "absent" }] })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.teacher).markTeachers({ date: monday, entries: [{ teacherId: "tA2", status: "absent" }] })).rejects.toThrow(ForbiddenError);
    expect(await as(db, actors.coord8).markTeachers({ date: monday, entries: [{ teacherId: "tA2", status: "absent" }] })).toMatchObject({ written: 1, coverOpened: 2 });
    const cover = (await as(db, actors.admin).listCover(monday)).filter((c) => c.absentTeacherId === "tA2");
    expect(cover.map((c) => c.state)).toEqual(["open", "open"]);
    expect(await as(db, actors.admin).whereIs("tA2", new Date(`${monday}T09:10:00+05:30`))).toBeDefined();
  });

  it("feeds the tracker from attendance and takes the cover back when the absence is corrected", async () => {
    const at = new Date(`${monday}T09:10:00+05:30`);
    const r = as(db, actors.admin, { now: () => at });
    expect((await r.whereIs("tA2", at))!.status).toBe("on_leave");
    await as(db, actors.coord8).markTeachers({ date: monday, entries: [{ teacherId: "tA2", status: "present", note: "marked by mistake" }] });
    expect((await r.whereIs("tA2", at))!.status).not.toBe("on_leave");
    expect((await r.listCover(monday)).filter((c) => c.absentTeacherId === "tA2").map((c) => c.state)).toEqual(["cancelled", "cancelled"]);
  });

  it("records a teacher's own leave request as attendance, and refuses on_leave check-ins", async () => {
    await as(db, actors.teacher).requestLeave({ date: monday });
    expect((await as(db, actors.teacher).listAttendance({ kind: "teacher", from: monday, to: monday })).map((x) => [x.subjectId, x.status])).toEqual([["tA", "leave"]]);
    await expect(as(db, actors.teacher).listAttendance({ kind: "teacher", teacherId: "tA2", from: monday, to: monday })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.teacher).checkin({ status: "on_leave" as never })).rejects.toThrow(ValidationError);
  });
});
