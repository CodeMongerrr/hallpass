import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ConflictError, ForbiddenError, ValidationError, type Envelope, type IntentResult } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import { actors, as, fixture, testDb } from "./test-db";
import { handleIntent } from "./intents";
import type { LiveEvent } from "./types";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
let asgId: string;
beforeAll(async () => {
  env = await testDb(); db = env.db; await fixture(db);
  const r = as(db, actors.teacher);
  const a = await r.createAssignment({ classId: "c7b", title: "Fractions", instructions: "Q1-Q10", dueAt: "2026-12-20T10:00:00+05:30" });
  await r.transitionAssignment(a.id, "submit");
  await r.transitionAssignment(a.id, "approve");
  asgId = a.id;
}, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

const work = async (studentId: string) => (await db.select().from(t.workItems).where(eq(t.workItems.assignmentId, asgId))).find((w) => w.studentId === studentId)!;

describe("doubts", () => {
  let doubtId: string;

  it("lets a student raise a doubt on an assignment and blocks their work on it, in one step", async () => {
    const events: LiveEvent[] = [];
    const d = await as(db, actors.student, { live: (e) => events.push(e) }).createDoubt({ assignmentId: asgId, questionRef: "Q3", body: "How do I find a common denominator?" });
    doubtId = d.id;
    expect(d).toMatchObject({ state: "open", studentId: "s1", studentUserId: "u1", classId: "c7b", assignmentTitle: "Fractions", questionRef: "Q3", messageCount: 1 });
    expect(d.messages[0]!.authorId).toBe(d.studentUserId);
    expect(await work("s1")).toMatchObject({ state: "blocked", blockedDoubtId: d.id });
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["work.changed", "doubt.changed"]));
    const audit = await db.select().from(t.auditEvents).where(eq(t.auditEvents.resourceId, d.id));
    expect(audit.map((a) => a.action)).toContain("doubt.create");
    expect(JSON.stringify(audit.map((a) => a.detail))).not.toMatch(/denominator/);
  });

  it("shows the doubt only to the student, their teachers, their coordinator and admins", async () => {
    await expect(as(db, actors.student8a).getDoubt(doubtId)).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.teacher8a).getDoubt(doubtId)).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.guardian).getDoubt(doubtId)).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.coord8).getDoubt(doubtId)).rejects.toThrow(ForbiddenError);
    expect((await as(db, actors.coord7).listDoubts({})).map((d) => d.id)).toContain(doubtId);
    expect((await as(db, actors.admin).getDoubt(doubtId)).id).toBe(doubtId);
    expect(await as(db, actors.student8a).listDoubts({})).toEqual([]);
    await expect(as(db, actors.coord7).replyDoubt(doubtId, { body: "hi" })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.guardian).createDoubt({ body: "x" })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.teacher).createDoubt({ body: "x" })).rejects.toThrow(ForbiddenError);
  });

  it("keeps teacher notes internal, answers on a teacher reply and reopens on a student follow-up", async () => {
    await as(db, actors.teacher).replyDoubt(doubtId, { body: "Riya often mixes these up", internal: true });
    expect((await as(db, actors.student).getDoubt(doubtId)).messages.some((m) => m.internal || m.body.includes("mixes"))).toBe(false);
    expect((await as(db, actors.teacher).getDoubt(doubtId)).state).toBe("open"); // an internal note answers nothing
    expect((await as(db, actors.teacher).replyDoubt(doubtId, { body: "List the multiples of each denominator." })).state).toBe("answered");
    expect((await as(db, actors.student).replyDoubt(doubtId, { body: "Still unsure about Q3b" })).state).toBe("open");
    const msgs = (await as(db, actors.teacher).getDoubt(doubtId)).messages;
    expect(msgs.map((m) => m.authorRole)).toEqual(["student", "teacher", "teacher", "student"]);
  });

  it("schedules for a date or lesson, teachers only", async () => {
    await expect(as(db, actors.teacher).transitionDoubt(doubtId, { event: "schedule" })).rejects.toThrow(ValidationError);
    await expect(as(db, actors.student).transitionDoubt(doubtId, { event: "schedule", scheduledFor: "2026-12-15" })).rejects.toThrow(ForbiddenError);
    expect(await as(db, actors.teacher).transitionDoubt(doubtId, { event: "schedule", scheduledFor: "2026-12-15" })).toMatchObject({ state: "scheduled", scheduledFor: "2026-12-15" });
    await expect(as(db, actors.teacher).transitionDoubt(doubtId, { event: "reopen" })).rejects.toThrow(ForbiddenError);
  });

  it("unblocks the work item when the doubt is resolved, in the same step", async () => {
    expect((await as(db, actors.teacher).transitionDoubt(doubtId, { event: "resolve" })).state).toBe("resolved");
    expect(await work("s1")).toMatchObject({ state: "in_progress", blockedDoubtId: null });
    await expect(as(db, actors.teacher).transitionDoubt(doubtId, { event: "resolve" })).rejects.toThrow(ConflictError);
    expect((await as(db, actors.student).transitionDoubt(doubtId, { event: "reopen" })).state).toBe("open");
  });

  it("raises a doubt with no assignment without touching work, and groups doubts within one class", async () => {
    const before = await work("s2");
    const a = await as(db, actors.student).createDoubt({ chapterRef: "Ch 4", body: "What is a ratio?" });
    const s2 = { ...actors.student, userId: "u2", studentId: "s2" };
    await db.update(t.students).set({ userId: "u2" }).where(eq(t.students.id, "s2"));
    const b = await as(db, s2).createDoubt({ assignmentId: asgId, body: "Q5?" });
    expect((await work("s2")).state).toBe("blocked");
    expect(before.state).toBe("assigned");
    const c = await as(db, actors.student8a).createDoubt({ body: "8-A doubt" });
    await expect(as(db, actors.teacher).groupDoubts({ title: "Mixed", doubtIds: [a.id, c.id] })).rejects.toThrow(ValidationError);
    await expect(as(db, actors.teacher8a).groupDoubts({ title: "Not mine", doubtIds: [a.id, b.id] })).rejects.toThrow(ForbiddenError);
    const g = await as(db, actors.teacher).groupDoubts({ title: "Fractions basics", assignmentId: asgId, doubtIds: [a.id, b.id] });
    expect((await as(db, actors.teacher).listDoubts({ groupId: g.id })).map((d) => d.id).sort()).toEqual([a.id, b.id].sort());
  });

  it("turns /stuck in chat into a doubt", async () => {
    const replies: string[] = [];
    const s3 = await db.select().from(t.workItems).where(eq(t.workItems.studentId, "s3"));
    expect(s3).toEqual([]); // no work for Kabir yet, so use Riya, whose item is in progress again
    const ctx = {
      env: { DB: env.d1, FILES: env.files, SCHOOL_LIVE: { idFromName: () => "x", get: () => ({ broadcast: async () => {} }) } } as unknown as Env,
      envelope: { correlationId: "corr-stuck", chat: { id: "c", type: "private" }, text: "stuck on Q7" } as unknown as Envelope,
      actor: actors.student, reply: async (text: string) => { replies.push(text); },
    };
    await handleIntent(ctx, { intent: "blocked_help", confidence: 1, entities: { assignmentRef: "Fractions", text: "stuck on Q7" }, missing: [], rationale: "test" } as IntentResult);
    expect(replies[0]).toMatch(/told your teacher/);
    const latest = (await as(db, actors.student).listDoubts({ assignmentId: asgId }))[0]!;
    expect(latest.lastMessage).toBe("stuck on Q7");
    expect((await work("s1")).blockedDoubtId).toBe(latest.id);
  });

  it("uses the forum topic's assignment when the message names none", async () => {
    const replies: string[] = [];
    const ctx = {
      env: { DB: env.d1, FILES: env.files, SCHOOL_LIVE: { idFromName: () => "x", get: () => ({ broadcast: async () => {} }) } } as unknown as Env,
      envelope: { correlationId: "corr-topic", chat: { id: "c", type: "group" }, text: "Q9 makes no sense" } as unknown as Envelope,
      actor: actors.student, reply: async (text: string) => { replies.push(text); }, topicAssignmentId: asgId,
    };
    const before = (await as(db, actors.student).listDoubts({ assignmentId: asgId })).length;
    await handleIntent(ctx, { intent: "blocked_help", confidence: 1, entities: { text: "Q9 makes no sense" }, missing: [], rationale: "test" } as IntentResult);
    expect((await as(db, actors.student).listDoubts({ assignmentId: asgId })).length).toBe(before + 1);
  });
});

