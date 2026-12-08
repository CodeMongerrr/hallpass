// Teaching drafts from an insight (#81): built only from the records still behind the group the teacher picked,
// visible to the people who may see the insight, audited, and never sent anywhere.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ConflictError, ForbiddenError, NotFoundError } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import { draftTeachingAction, fakeClient } from "@hallpass/ai";
import { actors, as, fixture, testDb } from "./test-db";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
let asgId: string;
let d1: string, d2: string;
const s2 = { ...actors.student, userId: "u2", studentId: "s2" };
const group = (evidenceIds: string[]) => ({ issue: "Finding a common denominator in Q3.", questionRef: "Q3", basis: "confirmed",
  students: [{ id: "s1", name: "Riya Sharma" }, { id: "s2", name: "Aarav Shah" }], evidenceIds });
let hash = "";
const store = async (groups: unknown[]) => {
  const ev = await as(db, actors.teacher).assignmentEvidence(asgId);
  await db.delete(t.assignmentInsights).where(eq(t.assignmentInsights.assignmentId, asgId));
  await db.insert(t.assignmentInsights).values({ assignmentId: asgId, schoolId: "A", evidenceHash: ev.evidenceHash, evidenceCount: ev.items.length,
    payload: { summary: "Two students are stuck on Q3.", groups }, model: "test", promptVersion: "insight-v1", generatedAt: new Date() });
  hash = ev.evidenceHash;
};

beforeAll(async () => {
  env = await testDb(); db = env.db; await fixture(db);
  await db.update(t.students).set({ userId: "u2" }).where(eq(t.students.id, "s2"));
  const r = as(db, actors.teacher);
  const a = await r.createAssignment({ classId: "c7b", title: "Fractions", instructions: "Q1-Q10", dueAt: "2027-01-10T10:00:00+05:30" });
  await r.transitionAssignment(a.id, "submit");
  await r.transitionAssignment(a.id, "approve");
  asgId = a.id;
  d1 = (await as(db, actors.student).createDoubt({ assignmentId: asgId, questionRef: "Q3", body: "Riya here, how do I find the common denominator? call 9876543210" })).id;
  d2 = (await as(db, s2).createDoubt({ assignmentId: asgId, questionRef: "Q3", body: "Q3 common denominator is confusing" })).id;
}, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

describe("teaching drafts from an insight (#81)", () => {
  it("uses only the records still behind the group, and the students who have one", async () => {
    await store([group([d1, d2, "gone-record"])]);
    const { input, stale } = await as(db, actors.teacher).teachingDraftInput(asgId, 0, hash);
    expect(stale).toBe(false);
    expect(input.group.evidenceIds).toEqual([d1, d2]);
    expect(input.evidence.map((e) => e.id).sort()).toEqual([d1, d2].sort());
    expect(input.group.students.map((s) => s.id).sort()).toEqual(["s1", "s2"]);

    let prompt = "";
    const draft = await draftTeachingAction(fakeClient((req) => { prompt = req.user; return { text: "Some of you asked about Q3. Find the smallest number both bottoms divide into." }; }), { ...input, kind: "reply" }, { correlationId: "c" });
    expect(draft).toMatchObject({ source: "model", audience: "group_students", uncertain: false });
    for (const s of ["Riya", "Aarav", "Sharma", "9876543210", "s1", d1]) expect(prompt).not.toContain(s);
  });

  it("is for the people who may see the insight, and records who drafted what", async () => {
    await expect(as(db, actors.teacher8a).teachingDraftInput(asgId, 0, hash)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(as(db, actors.student).teachingDraftInput(asgId, 0, hash)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await as(db, actors.coord7).teachingDraftInput(asgId, 0, hash)).input.group.evidenceIds).toHaveLength(2);
    await as(db, actors.teacher).recordTeachingDraft(asgId, { kind: "reply", group: 0, source: "model", uncertain: false });
    const row = await db.query.auditEvents.findFirst({ where: eq(t.auditEvents.action, "insight.draft") });
    expect(row).toMatchObject({ resourceId: asgId, outcome: "ok", detail: { kind: "reply", group: 0, source: "model", uncertain: false } });
  });

  it("refuses a group that isn't there or whose records are all gone, and says when the evidence moved on", async () => {
    await expect(as(db, actors.teacher).teachingDraftInput(asgId, 3, hash)).rejects.toBeInstanceOf(NotFoundError);
    await expect(as(db, actors.teacher).teachingDraftInput(asgId, 0, "an-older-summary")).rejects.toThrow(/summary was refreshed/); // group 0 may be another group now
    await store([group(["gone-1", "gone-2"])]);
    await expect(as(db, actors.teacher).teachingDraftInput(asgId, 0, hash)).rejects.toBeInstanceOf(ConflictError);
    await store([group([d1, d2])]);
    await as(db, actors.student).replyDoubt(d1, { body: "still stuck" });
    expect((await as(db, actors.teacher).teachingDraftInput(asgId, 0, hash)).stale).toBe(true);
  });
});
