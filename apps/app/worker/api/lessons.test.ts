import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ForbiddenError, NotFoundError, ValidationError } from "@hallpass/core";
import type { DB } from "@hallpass/db";
import { actors, as, fixture, testDb } from "./test-db";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
let raoSlot: string, dasSlot: string;
beforeAll(async () => {
  env = await testDb(); db = env.db; await fixture(db);
  const admin = as(db, actors.admin);
  const b = await admin.saveBuilding({ name: "Main" });
  await admin.saveRoom({ buildingId: b.id, name: "Room 1", floor: 0, x: 0, y: 0, w: 100, h: 100, kind: "classroom" });
  await admin.saveRoom({ buildingId: b.id, name: "Lab 2", floor: 0, x: 200, y: 0, w: 100, h: 100, kind: "lab" });
  await admin.importTimetable(["teacher_email,class,room,subject,weekday,start,end",
    "rao@a.test,7-B,Room 1,Maths,1,09:00,09:45", "das@a.test,8-A,Lab 2,Science,1,10:00,10:45"].join("\n"));
  const slots = await admin.listTimetable({});
  raoSlot = slots.find((s) => s.teacherId === "tA")!.id;
  dasSlot = slots.find((s) => s.teacherId === "tA2")!.id;
}, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

const mon = "2026-12-07", nextMon = "2026-12-14";

describe("lessons", () => {
  let lessonId: string;

  it("opens one lesson per slot and day, for the class's teacher only", async () => {
    const l = await as(db, actors.teacher).openLesson({ slotId: raoSlot, date: mon });
    lessonId = l.id;
    expect(l).toMatchObject({ status: "planned", classId: "c7b", start: "09:00", end: "09:45", subject: "Maths", topic: null });
    expect((await as(db, actors.teacher).openLesson({ slotId: raoSlot, date: mon })).id).toBe(l.id);
    await expect(as(db, actors.teacher8a).openLesson({ slotId: raoSlot, date: mon })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.admin).openLesson({ slotId: raoSlot, date: mon })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.teacher).openLesson({ slotId: raoSlot, date: "2026-12-08" })).rejects.toThrow(/weekday/);
  });

  it("carries an unfinished topic to the next lesson of that class and subject", async () => {
    expect(await as(db, actors.teacher).completeLesson(lessonId, { status: "partial", topic: "Equivalent fractions" })).toMatchObject({ status: "partial", topic: "Equivalent fractions" });
    expect((await as(db, actors.teacher).openLesson({ slotId: raoSlot, date: nextMon })).topic).toBe("Equivalent fractions");
    await expect(as(db, actors.teacher8a).completeLesson(lessonId, { status: "completed" })).rejects.toThrow(ForbiddenError);
  });

  it("shares notes with the class and lets only those who may see them download", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.7 notes").buffer as ArrayBuffer;
    const l = await as(db, actors.teacher, { files: env.files }).attachNotes(lessonId, { bytes: pdf });
    expect(l.notesDocumentId).toBeTruthy();
    const notes = await as(db, actors.student).classNotes("c7b");
    expect(notes).toEqual([expect.objectContaining({ lessonId, subject: "Maths", topic: "Equivalent fractions", mime: "application/pdf" })]);
    expect(await (await as(db, actors.student, { files: env.files }).readFile(notes[0]!.fileKey))!.text()).toBe("%PDF-1.7 notes");
    await expect(as(db, actors.student8a).classNotes("c7b")).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.student8a, { files: env.files }).readFile(notes[0]!.fileKey)).rejects.toThrow(NotFoundError);
    await expect(as(db, actors.guardian).classNotes("c7b")).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.teacher8a, { files: env.files }).attachNotes(lessonId, { bytes: pdf })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.teacher, { files: env.files }).attachNotes(lessonId, { bytes: new TextEncoder().encode("MZ").buffer as ArrayBuffer })).rejects.toThrow(/unsupported/);
  });

  it("lists doubts scheduled for a lesson and closes them when it is marked", async () => {
    const next = await as(db, actors.teacher).openLesson({ slotId: raoSlot, date: nextMon });
    const d = await as(db, actors.student).createDoubt({ body: "Why do we cross-multiply?" });
    const other = await as(db, actors.student).createDoubt({ body: "Unrelated" });
    const das = await as(db, actors.teacher8a).openLesson({ slotId: dasSlot, date: mon });
    await expect(as(db, actors.teacher).transitionDoubt(d.id, { event: "schedule", lessonId: das.id })).rejects.toThrow(/another class/);
    await as(db, actors.teacher).transitionDoubt(d.id, { event: "schedule", lessonId: next.id });
    expect((await as(db, actors.teacher).openLesson({ slotId: raoSlot, date: nextMon })).scheduledDoubtIds).toEqual([d.id]);
    await expect(as(db, actors.teacher).completeLesson(next.id, { status: "completed", resolvedDoubtIds: [other.id] })).rejects.toThrow(ValidationError);
    const done = await as(db, actors.teacher).completeLesson(next.id, { status: "completed", resolvedDoubtIds: [d.id] });
    expect(done.scheduledDoubtIds).toEqual([]);
    expect((await as(db, actors.student).getDoubt(d.id)).state).toBe("resolved");
  });

  it("shows the lesson list to the class's staff only", async () => {
    expect((await as(db, actors.coord7).listLessons({ classId: "c7b" })).length).toBe(2);
    await expect(as(db, actors.coord7).listLessons({ classId: "c8a" })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.student).listLessons({ classId: "c7b" })).rejects.toThrow(ForbiddenError);
    expect((await as(db, actors.admin).listLessons({ classId: "c7b", from: nextMon, to: nextMon })).map((l) => l.date)).toEqual([nextMon]);
  });

  it("closes only the questions the teacher ticks, and a lesson that wasn't held closes none", async () => {
    const t = as(db, actors.teacher), st = as(db, actors.student);
    const postponed = await t.openLesson({ slotId: raoSlot, date: "2026-12-21" });
    const later = await t.openLesson({ slotId: raoSlot, date: "2026-12-28" });
    const [a, b] = [await st.createDoubt({ body: "First" }), await st.createDoubt({ body: "Second" })];
    for (const d of [a, b]) await t.transitionDoubt(d.id, { event: "schedule", lessonId: postponed.id });
    await expect(t.completeLesson(postponed.id, { status: "not_held", topic: "Moved", resolvedDoubtIds: [a.id] })).rejects.toThrow(ValidationError);
    await t.completeLesson(postponed.id, { status: "not_held", topic: "Moved" });
    expect((await st.getDoubt(a.id)).state).toBe("scheduled");
    expect((await st.getDoubt(b.id)).state).toBe("scheduled");
    for (const d of [a, b]) await t.transitionDoubt(d.id, { event: "schedule", lessonId: later.id }); // moved after the postponement
    await t.completeLesson(later.id, { status: "completed", resolvedDoubtIds: [a.id] });
    expect((await st.getDoubt(a.id)).state).toBe("resolved");
    expect((await st.getDoubt(b.id)).state).toBe("scheduled");
  });
});
