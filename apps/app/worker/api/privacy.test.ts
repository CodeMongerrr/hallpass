// #89: retention cleanup, holds, exports and offboarding on a synthetic school. Nothing here is real data.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import { actors, as, fixture, testDb } from "./test-db";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
const DAY = 86_400_000;
const NOW = new Date("2026-12-09T06:00:00Z");
const old = new Date(NOW.getTime() - 40 * DAY), recent = new Date(NOW.getTime() - 2 * DAY);
const adminB = { userId: "admB", schoolId: "B", role: "admin" } as never;
const A = (extra = {}) => as(db, actors.admin, { files: env.files, now: () => NOW, ...extra });

const envelope = (text: string) => ({ id: "e", correlationId: "c", channel: "telegram", providerMessageId: "p", from: { channelUserId: "1", displayName: "Riya S" },
  chat: { id: "1", type: "private" }, kind: "text", text, location: { lat: 1, lng: 2, live: false }, receivedAt: old.toISOString() });

beforeAll(async () => {
  env = await testDb(); db = env.db; await fixture(db);
  await db.insert(t.users).values({ id: "admB", schoolId: "B", role: "admin", name: "Admin B", email: "admin@b.test" });
  for (const [school, n] of [["A", "1"], ["A", "2"], ["B", "3"]] as const) {
    await db.insert(t.inboundMessages).values({ id: `in${n}`, channel: "telegram", providerMessageId: `p${n}`, schoolId: school, correlationId: "c",
      envelope: envelope(`my phone is 98765${n}`), status: "done", receivedAt: n === "2" ? recent : old });
    await db.insert(t.outbox).values({ id: `out${n}`, idemKey: `k${n}`, schoolId: school, correlationId: "c", channel: "telegram", chatId: "1",
      payload: { kind: "text", text: `Riya, your essay is due ${n}` }, status: "sent", createdAt: n === "2" ? recent : old });
    await db.insert(t.teacherCheckins).values({ id: `ck${n}`, schoolId: school, teacherId: school === "A" ? "tA" : "tB", status: "in_room", source: "web",
      at: n === "2" ? recent : old, expiresAt: n === "2" ? recent : old });
    await db.insert(t.aiRuns).values({ id: `ai${n}`, schoolId: school, correlationId: "c", task: "classify_intent", model: "m", promptVersion: "v1", ok: true,
      at: new Date(NOW.getTime() - (n === "2" ? 10 : 200) * DAY) });
  }
}, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

describe("retention", () => {
  it("shows what is kept and what cleanup would change, to admins only", async () => {
    const o = await A().privacyOverview();
    expect(o.categories.find((c) => c.key === "academic")).toMatchObject({ action: "keep", due: null });
    expect(Object.fromEntries(o.categories.filter((c) => c.due !== null).map((c) => [c.key, c.due])))
      .toEqual({ chat_messages: 1, sent_messages: 1, staff_locations: 1, model_telemetry: 1, exports: 0 });
    await expect(as(db, actors.teacher).privacyOverview()).rejects.toThrow(ForbiddenError);
  });

  it("previews without changing anything, then redacts and deletes only what is past its window, in this school only", async () => {
    const job = await A().previewCleanup();
    expect(job).toMatchObject({ kind: "cleanup", state: "previewed", plan: { chat_messages: { due: 1 } } });
    expect((await db.query.inboundMessages.findFirst({ where: (m, { eq }) => eq(m.id, "in1") }))!.envelope).toMatchObject({ text: "my phone is 987651" }); // dry run
    const done = await A().runDataJob(job.id);
    expect(done).toMatchObject({ state: "done", result: { chat_messages: { changed: 1 }, sent_messages: { changed: 1 }, staff_locations: { changed: 1 }, model_telemetry: { changed: 1 } } });
    const in1 = (await db.query.inboundMessages.findFirst({ where: (m, { eq }) => eq(m.id, "in1") }))!;
    expect(JSON.stringify(in1.envelope)).not.toMatch(/98765|Riya S|"location"/); // text, name and location gone
    expect(in1).toMatchObject({ status: "done", envelope: { kind: "text", chat: { id: "1" } } }); // the record of the message stays
    expect((await db.query.inboundMessages.findFirst({ where: (m, { eq }) => eq(m.id, "in2") }))!.envelope).toMatchObject({ text: "my phone is 987652" }); // recent: kept
    expect((await db.query.outbox.findFirst({ where: (m, { eq }) => eq(m.id, "out1") }))!.payload).toMatchObject({ text: "", redacted: true });
    expect((await db.select().from(t.teacherCheckins)).map((c) => c.id).sort()).toEqual(["ck2", "ck3"]);
    expect((await db.query.inboundMessages.findFirst({ where: (m, { eq }) => eq(m.id, "in3") }))!.envelope).toMatchObject({ text: "my phone is 987653" }); // school B untouched
    expect(await A().runDataJob(job.id)).toEqual(done); // a repeat returns the receipt
    expect((await A().previewCleanup()).plan).toMatchObject({ chat_messages: { due: 0 }, staff_locations: { due: 0 } }); // nothing reappears
  });

  it("leaves a held category alone until the hold is released", async () => {
    await db.insert(t.teacherCheckins).values({ id: "ck4", schoolId: "A", teacherId: "tA", status: "free", source: "web", at: old, expiresAt: old });
    const hold = await A().holdRetention("staff_locations", "Attendance appeal for 7-B");
    await expect(A().holdRetention("academic", "x")).rejects.toThrow(ValidationError);
    const held = await A().runDataJob((await A().previewCleanup()).id);
    expect(held.result).toMatchObject({ staff_locations: { held: true } });
    expect((await db.select().from(t.teacherCheckins)).some((c) => c.id === "ck4")).toBe(true);
    await A().releaseHold(hold.id);
    await A().runDataJob((await A().previewCleanup()).id);
    expect((await db.select().from(t.teacherCheckins)).some((c) => c.id === "ck4")).toBe(false);
  });

  it("refuses a stale preview and another school's admin", async () => {
    const job = await A().previewCleanup();
    await expect(A({ now: () => new Date(NOW.getTime() + 2 * 3_600_000) }).runDataJob(job.id)).rejects.toThrow(ConflictError);
    await expect(as(db, adminB, { files: env.files, now: () => NOW }).runDataJob(job.id)).rejects.toThrow(NotFoundError);
  });
});

describe("student export", () => {
  it("holds one student's records and nobody else's, and stops downloading after a day", async () => {
    await db.insert(t.attendance).values([{ id: "at1", schoolId: "A", subjectKind: "student", subjectId: "s1", classId: "c7b", date: "2026-12-08", status: "present", markedBy: "tA", source: "web" },
      { id: "at2", schoolId: "A", subjectKind: "student", subjectId: "s2", classId: "c7b", date: "2026-12-08", status: "absent", markedBy: "tA", source: "web" }]);
    const job = await A().previewExport("s1");
    expect(job.plan).toMatchObject({ student: "Riya Sharma", attendance: 1 });
    const done = await A().runDataJob(job.id);
    expect(done).toMatchObject({ state: "done", downloadable: true });
    const file = await A().downloadExport(job.id);
    const body = JSON.parse(file.body);
    expect(body).toMatchObject({ student: { name: "Riya Sharma", class: "7-B" }, attendance: [{ date: "2026-12-08", status: "present" }] });
    expect(file.body).not.toMatch(/Aarav|s2|prompt/i);
    await expect(A({ now: () => new Date(NOW.getTime() + 25 * 3_600_000) }).downloadExport(job.id)).rejects.toThrow(/expired/);
    await expect(as(db, adminB, { files: env.files }).previewExport("s1")).rejects.toThrow(); // another school's student
  });

  it("finishes the other categories when one fails, and a re-run completes it", async () => {
    const later = new Date(NOW.getTime() + 2 * DAY); // the export above has expired by then
    const broken = { ...env.files, delete: async () => { throw new Error("storage down"); } } as unknown as R2Bucket;
    const job = await A({ now: () => later, files: broken }).previewCleanup();
    const failed = await A({ now: () => later, files: broken }).runDataJob(job.id);
    expect(failed).toMatchObject({ state: "failed", result: { exports: { error: "error" }, staff_locations: { changed: 0 } } });
    expect(await A({ now: () => later }).runDataJob(job.id)).toMatchObject({ state: "done", result: { exports: { changed: 1 } } });
  });
});

describe("offboarding", () => {
  it("ends sign-in, chat links and class access, keeps the records they made", async () => {
    await db.insert(t.channelIdentities).values({ channel: "telegram", channelUserId: "555", userId: "tA2", schoolId: "A" });
    await db.insert(t.attendance).values({ id: "at3", schoolId: "A", subjectKind: "student", subjectId: "s3", classId: "c8a", date: "2026-12-08", status: "present", markedBy: "tA2", source: "web" });
    const job = await A().previewOffboard("tA2");
    expect(job.plan).toMatchObject({ name: "Mr Das", ends: { chatLinks: 1, classes: 1 }, kept: { attendanceMarked: 1 } });
    expect(await db.select().from(t.channelIdentities).then((r) => r.length)).toBe(1); // preview changes nothing
    await A().runDataJob(job.id);
    expect(await db.select().from(t.channelIdentities)).toEqual([]);
    expect((await db.select().from(t.teacherClasses)).some((x) => x.teacherId === "tA2")).toBe(false);
    expect((await db.select().from(t.attendance)).some((x) => x.id === "at3")).toBe(true); // records stay
    expect(await db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, "tA2") })).toBeDefined(); // their name stays on old records
    await expect(A().previewOffboard("admA")).rejects.toThrow(/yourself/);
    await expect(A().previewOffboard("s1")).rejects.toThrow(NotFoundError); // not a user id
    await expect(as(db, { userId: "tA", schoolId: "A", role: "admin" } as never, { now: () => NOW }).previewOffboard("admA")).rejects.toThrow(/only admin/);
  });
});
