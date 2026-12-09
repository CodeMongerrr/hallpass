import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ConflictError, ForbiddenError, NotFoundError } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import { actors, as, fixture, testDb } from "./test-db";
import { traceFacts, type TraceEvent } from "@hallpass/ai";
import { claimIdempotency, decidingEvent, finishIdempotency, loadActor, previewInvite, purgeIdempotency, redeemInvite, sha256Hex } from "./repo";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
beforeAll(async () => { env = await testDb(); db = env.db; await fixture(db); }, 30_000); // Miniflare start-up is slow under load
afterAll(async () => { await env.mf.dispose(); }, 30_000);

const due = "2026-12-10T10:00:00+05:30";
const denials = async () => db.select().from(t.auditEvents).where(eq(t.auditEvents.outcome, "denied"));

async function publishedIn7b(title = "Fractions worksheet") {
  const a = await as(db, actors.teacher).createAssignment({ classId: "c7b", title, instructions: "Q1-Q10", dueAt: due });
  await as(db, actors.teacher).transitionAssignment(a.id, "submit");
  await as(db, actors.teacher).transitionAssignment(a.id, "approve");
  return as(db, actors.teacher).getAssignment(a.id);
}

describe("loadActor", () => {
  it("builds relationships from the database", async () => {
    expect(await loadActor(db, "tA")).toMatchObject({ role: "teacher", schoolId: "A", classIds: ["c7b"] });
    expect(await loadActor(db, "u1")).toMatchObject({ role: "student", studentId: "s1" });
    expect(await loadActor(db, "gA")).toMatchObject({ role: "guardian", childIds: ["s1"] });
    expect(await loadActor(db, "u1")).toMatchObject({ classIds: ["c7b"] });
    expect(await loadActor(db, "crd7")).toMatchObject({ role: "coordinator", classIds: ["c7b"], teacherIds: ["tA"] });
    const c8 = (await loadActor(db, "crd8"))!;
    expect(c8.classIds).toEqual(["c8a"]);
    expect(c8.teacherIds!.sort()).toEqual(["tA2", "tA3"]);
  });
});

describe("repo scoping", () => {
  it("lets a teacher create in their own class and denies another class, with an audit row and no names", async () => {
    await expect(as(db, actors.teacher).createAssignment({ classId: "c7b", title: "Essay", instructions: "x", dueAt: due })).resolves.toMatchObject({ state: "draft" });
    await expect(as(db, actors.teacher).createAssignment({ classId: "c8a", title: "Essay", instructions: "x", dueAt: due })).rejects.toThrow(ForbiddenError);
    const d = (await denials()).find((r) => r.action === "assignment.create" && r.resourceId === "c8a")!;
    expect(d).toMatchObject({ schoolId: "A", actorId: "tA", correlationId: "corr-test" });
    expect(d.detail).toMatchObject({ reason: "not_your_class" });
    expect(JSON.stringify(d.detail)).not.toMatch(/Rao|Riya|Kabir/);
  });

  it("treats another school's ids as not found and audits the attempt", async () => {
    const theirs = await as(db, actors.teacherB).createAssignment({ classId: "cB", title: "B work", instructions: "x", dueAt: due });
    await expect(as(db, actors.admin).getAssignment(theirs.id)).rejects.toThrow(NotFoundError);
    await expect(as(db, actors.teacher).listStudents("cB")).rejects.toThrow(NotFoundError);
    expect((await denials()).some((r) => r.resourceId === theirs.id && r.schoolId === "A")).toBe(true);
    expect((await as(db, actors.admin).listAssignments()).every((a) => a.classId !== "cB")).toBe(true);
  });

  it("never lists another school's classes or teachers", async () => {
    expect((await as(db, actors.admin).listClasses()).map((c) => c.id).sort()).toEqual(["c7b", "c8a"]);
    expect((await as(db, actors.teacher).listTeachers()).map((x) => x.id)).not.toContain("tB");
  });

  it("shows join codes only to admins and the class's teachers", async () => {
    const list = await as(db, actors.teacher).listClasses();
    expect(list.find((c) => c.id === "c7b")!.joinCode).toBe("J7B");
    expect(list.find((c) => c.id === "c8a")!.joinCode).toBeNull();
    const mine = await as(db, actors.student).listClasses();
    expect(mine.map((c) => c.id)).toEqual(["c7b"]);
    expect(mine[0]!.joinCode).toBeNull(); // a student's own class code stays hidden
    expect((await as(db, actors.coord7).listClasses()).find((c) => c.id === "c7b")!.joinCode).toBe("J7B");
  });

  it("scopes a coordinator to their grades", async () => {
    expect((await as(db, actors.coord7).listStudents("c7b")).length).toBeGreaterThan(0);
    await expect(as(db, actors.coord7).listStudents("c8a")).rejects.toThrow(ForbiddenError);
    await as(db, actors.teacher8a).createAssignment({ classId: "c8a", title: "Grade 8 only", instructions: "x", dueAt: due });
    const mine = await as(db, actors.coord7).listAssignments();
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((a) => a.classId === "c7b")).toBe(true);
    await expect(as(db, actors.coord7).createAssignment({ classId: "c7b", title: "x", instructions: "x", dueAt: due })).rejects.toThrow(ForbiddenError);
    const denied = (await denials()).find((r) => r.actorId === "crd7" && r.resourceId === "c8a")!;
    expect(denied.detail).toMatchObject({ reason: "not_your_class" });
  });

  it("never lets a student search classmates' work through the feedback lookup", async () => {
    await expect(as(db, actors.student).findWork("Fractions", "Aarav")).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.guardian).findWork("Fractions", "Riya")).rejects.toThrow(ForbiddenError);
    expect(await as(db, actors.teacher).findWork("no such assignment", "Aarav")).toEqual([]);
  });

  it("denies students and guardians staff actions", async () => {
    await expect(as(db, actors.student).listStudents("c7b")).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.guardian).listTeachers()).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.student).whereabouts(new Date())).rejects.toThrow(ForbiddenError);
  });
});

describe("assignments and work", () => {
  it("creates one work item per targeted student on approve, in the same batch as the audit row", async () => {
    const a = await publishedIn7b();
    expect(a.state).toBe("published");
    expect(a.work.map((w) => w.studentId).sort()).toEqual(["s1", "s2"]);
    const rows = await db.select().from(t.auditEvents).where(eq(t.auditEvents.resourceId, a.id));
    expect(rows.find((r) => r.action === "assignment.approve")!.detail).toMatchObject({ from: "pending_approval", to: "published", workItems: 2 });
  });

  it("rejects illegal transitions", async () => {
    const a = await publishedIn7b();
    await expect(as(db, actors.teacher).transitionAssignment(a.id, "approve")).rejects.toThrow(ConflictError);
  });

  it("targets a single student", async () => {
    const a = await as(db, actors.teacher).createAssignment({ classId: "c7b", title: "Retest", instructions: "x", dueAt: due, targets: [{ kind: "student", id: "s2" }] });
    await as(db, actors.teacher).transitionAssignment(a.id, "submit");
    await as(db, actors.teacher).transitionAssignment(a.id, "approve");
    expect((await as(db, actors.teacher).getAssignment(a.id)).work.map((w) => w.studentId)).toEqual(["s2"]);
    await expect(as(db, actors.teacher).createAssignment({ classId: "c7b", title: "x", instructions: "x", dueAt: due, targets: [{ kind: "student", id: "s3" }] })).rejects.toThrow(/another class/);
  });

  it("walks progress, stuck, submit, revision, resubmit, complete", async () => {
    const a = await publishedIn7b("Walkthrough");
    const wi = a.work.find((w) => w.studentId === "s1")!.id;
    const me = as(db, actors.student);
    expect((await me.transitionWork(wi, "progress")).state).toBe("in_progress");
    expect(await me.transitionWork(wi, "stuck", "Q3 makes no sense")).toMatchObject({ state: "blocked", blockedReason: "Q3 makes no sense" });
    const s1 = await me.submit(wi, { text: "my answers" });
    expect(s1.attempt).toBe(1);
    await expect(as(db, actors.teacher8a).giveFeedback(s1.id, { decision: "revision", body: "redo" })).rejects.toThrow(ForbiddenError);
    await as(db, actors.teacher).giveFeedback(s1.id, { decision: "revision", body: "Show working for Q3" });
    expect((await me.getWorkItem(wi)).state).toBe("revision_requested");
    const s2 = await me.submit(wi, { text: "with working" });
    expect(s2.attempt).toBe(2);
    await as(db, actors.teacher).giveFeedback(s2.id, { decision: "complete", body: "Good" });
    expect((await me.getWorkItem(wi)).state).toBe("completed");
    await expect(me.transitionWork(wi, "progress")).rejects.toThrow(ConflictError);
  });

  it("does not let a student touch another student's work", async () => {
    const a = await publishedIn7b("Not yours");
    const other = a.work.find((w) => w.studentId === "s2")!.id;
    await expect(as(db, actors.student).transitionWork(other, "progress")).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.student).submit(other, { text: "hi" })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.student).transitionWork(other, "complete" as never)).rejects.toThrow(ForbiddenError);
  });

  it("blocks student actions once an assignment is cancelled, and a losing publish creates no work", async () => {
    const a = await publishedIn7b("Cancelled");
    const wi = a.work.find((w) => w.studentId === "s1")!.id;
    await as(db, actors.teacher).transitionAssignment(a.id, "cancel");
    await expect(as(db, actors.student).submit(wi, { text: "late" })).rejects.toThrow(/cancelled/);
    await expect(as(db, actors.student).transitionWork(wi, "progress")).rejects.toThrow(ConflictError);

    const b = await as(db, actors.teacher).createAssignment({ classId: "c7b", title: "Raced", instructions: "x", dueAt: due });
    await as(db, actors.teacher).transitionAssignment(b.id, "submit");
    const r = await Promise.allSettled([as(db, actors.admin).transitionAssignment(b.id, "cancel"), as(db, actors.teacher).transitionAssignment(b.id, "approve")]);
    const detail = await as(db, actors.teacher).getAssignment(b.id);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(detail.work.length).toBe(detail.state === "published" ? 2 : 0);
  });

  it("lets exactly one of two racing transitions win, with one audit row", async () => {
    const a = await publishedIn7b("Race");
    const wi = a.work.find((w) => w.studentId === "s1")!.id;
    const r = await Promise.allSettled([as(db, actors.student).transitionWork(wi, "stuck"), as(db, actors.student).transitionWork(wi, "stuck")]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const ok = await db.select().from(t.auditEvents).where(eq(t.auditEvents.resourceId, wi));
    expect(ok.filter((x) => x.outcome === "ok")).toHaveLength(1);
  });

  it("stores uploads under a sha256 key with MIME from magic bytes and rejects unknown types", async () => {
    const a = await publishedIn7b("Upload");
    const wi = a.work.find((w) => w.studentId === "s1")!.id;
    await expect(as(db, actors.student, { files: env.files }).submit(wi, { file: { bytes: new TextEncoder().encode("MZ fake exe").buffer as ArrayBuffer } })).rejects.toThrow(/unsupported/);
    const pdf = new TextEncoder().encode("%PDF-1.7 hello").buffer as ArrayBuffer;
    const s = await as(db, actors.student, { files: env.files }).submit(wi, { file: { bytes: pdf, name: "x.exe" } });
    expect(s).toMatchObject({ mime: "application/pdf", fileKey: `A/${await sha256Hex(pdf)}` });
    expect(await (await as(db, actors.teacher, { files: env.files }).readFile(s.fileKey!))!.text()).toBe("%PDF-1.7 hello");
    await expect(as(db, actors.teacher8a, { files: env.files }).readFile(s.fileKey!)).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.guardian, { files: env.files }).readFile(s.fileKey!)).rejects.toThrow(ForbiddenError);
  });

  it("gives guardians the limited view of their own child only", async () => {
    const a = await publishedIn7b("Guardian view");
    const wi = a.work.find((w) => w.studentId === "s1")!.id;
    const s = await as(db, actors.student).submit(wi, { text: "done" });
    await as(db, actors.teacher).giveFeedback(s.id, { decision: "comment", body: "private note" });
    const g = await as(db, actors.guardian).studentWork("s1");
    expect(g.length).toBeGreaterThan(0);
    expect(g.every((w) => w.feedback === undefined)).toBe(true);
    expect((await as(db, actors.student).studentWork("s1")).find((w) => w.workItemId === wi)!.feedback![0]!.body).toBe("private note");
    await expect(as(db, actors.guardian).studentWork("s2")).rejects.toThrow(ForbiddenError);
  });

  it("finds homework due the same school-day", async () => {
    await as(db, actors.teacher).createAssignment({ classId: "c7b", title: "Late night", instructions: "x", dueAt: "2026-12-10T23:30:00+05:30" }).then((a) => as(db, actors.teacher).transitionAssignment(a.id, "submit"));
    const c = await as(db, actors.teacher).collisions("c7b", "2026-12-10");
    expect(c.items.map((i) => i.title)).toContain("Late night");
    expect(c.items.length).toBeGreaterThanOrEqual(2);
    expect((await as(db, actors.teacher).collisions("c7b", "2026-12-11")).items.map((i) => i.title)).not.toContain("Late night");
  });
});

describe("roster", () => {
  it("classifies exact, near and new rows and commits only reviewed rows", async () => {
    const p = await as(db, actors.teacher).rosterPreview("c7b", [
      { name: "Riya Sharma", guardianPhone: "+91 98765 43210" }, { name: "Arav Shah" }, { name: "Meera Nair", guardianName: "Mr Nair", guardianPhone: "9000000001" },
    ]);
    expect(p.map((r) => r.match)).toEqual(["exact", "near", "none"]);
    expect(p[1]!.candidate!.id).toBe("s2");
    const r = await as(db, actors.teacher).rosterCommit("c7b", [{ ...p[0]!, decision: "skip" }, { ...p[1]!, decision: { mergeInto: "s2" } }, { ...p[2]!, decision: "new" }]);
    expect(r).toMatchObject({ created: 1, skipped: 1, merged: 1 });
    expect((await as(db, actors.teacher).listStudents("c7b")).map((s) => s.name)).toContain("Meera Nair");
    await expect(as(db, actors.teacher).rosterCommit("c8a", [])).rejects.toThrow(ForbiddenError);
  });
});

describe("invites", () => {
  it("stores codes hashed, redeems once, and binds role and record", async () => {
    const inv = await as(db, actors.teacher).createInvite({ role: "guardian", studentId: "s2" }, "hallpass_aibot", "+91 98000 11223");
    expect(inv.telegramLink).toBe(`https://t.me/hallpass_aibot?start=${inv.code}`);
    expect(inv.whatsappLink).toBe(`https://wa.me/919800011223?text=JOIN%20${inv.code}`);
    expect(await previewInvite(db, inv.code, new Date(), "+91 98000 11223")).toMatchObject({ valid: true, role: "guardian", whatsappLink: inv.whatsappLink });
    const row = (await db.select().from(t.invites)).at(-1)!;
    expect(row.codeHash).toBe(await sha256Hex(inv.code));
    expect(JSON.stringify(row)).not.toContain(inv.code);
    const { userId } = await redeemInvite(db, { code: inv.code, name: "Aarav's mum", email: "mum@x.test", passwordHash: "h", correlationId: "c" });
    expect(await loadActor(db, userId)).toMatchObject({ role: "guardian", schoolId: "A", childIds: ["s2"] });
    await db.insert(t.channelIdentities).values({ channel: "whatsapp", channelUserId: "919811112222", userId, schoolId: "A", preferred: true });
    expect(await as(db, (await loadActor(db, userId))!).guardianDelivery()).toMatchObject({ telegramLinked: false, whatsappLinked: true, preferredChannel: "whatsapp" });
    await expect(redeemInvite(db, { code: inv.code, name: "again", email: "again@x.test", passwordHash: "h", correlationId: "c" })).rejects.toThrow(NotFoundError);
  });

  it("rejects expired codes and teachers inviting outside their class", async () => {
    const inv = await as(db, actors.admin).createInvite({ role: "student", studentId: "s2" });
    await expect(redeemInvite(db, { code: inv.code, name: "late", email: "late@x.test", passwordHash: "h", correlationId: "c", now: new Date(Date.now() + 73 * 3600_000) })).rejects.toThrow(NotFoundError);
    await expect(as(db, actors.teacher).createInvite({ role: "student", studentId: "s3" })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.teacher).createInvite({ role: "teacher" })).rejects.toThrow(ForbiddenError);
  });
});

describe("audit timeline", () => {
  it("returns one correlation chain in order, and teachers only see chains they took part in", async () => {
    const r = as(db, actors.teacher, { correlationId: "corr-chain" });
    const a = await r.createAssignment({ classId: "c7b", title: "Chain", instructions: "x", dueAt: due });
    await r.transitionAssignment(a.id, "submit");
    const chain = await as(db, actors.admin).auditTimeline({ correlationId: "corr-chain" });
    expect(chain.map((e) => e.action)).toEqual(["assignment.create", "assignment.create"]);
    expect((await as(db, actors.teacher).auditTimeline({ correlationId: "corr-chain" })).length).toBe(2);
    await expect(as(db, actors.teacher8a).auditTimeline({ correlationId: "corr-chain" })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.student).auditTimeline({})).rejects.toThrow(ForbiddenError);
  });
});

describe("idempotency store", () => {
  const ref = { scope: "u1", route: "POST /api/x", key: "k-000001" };
  it("lets only the current claim write its result, so a request that outlived its claim changes nothing", async () => {
    const t0 = new Date("2026-12-08T10:00:00Z");
    const first = await claimIdempotency(db, { ...ref, bodyHash: "h", now: t0 });
    if (first.kind !== "new") throw new Error("expected a new claim");
    expect(await claimIdempotency(db, { ...ref, bodyHash: "h", now: new Date(t0.getTime() + 60_000) })).toEqual({ kind: "in_progress" });
    const retry = await claimIdempotency(db, { ...ref, bodyHash: "h", now: new Date(t0.getTime() + 11 * 60_000) });
    if (retry.kind !== "new") throw new Error("expected the abandoned claim to be replaced");
    await finishIdempotency(db, { ...ref, token: first.token }, { status: 201, contentType: "application/json", response: "late" });
    await finishIdempotency(db, { ...ref, token: retry.token }, { status: 201, contentType: "application/json", response: "current" });
    expect(await claimIdempotency(db, { ...ref, bodyHash: "h", now: new Date(t0.getTime() + 12 * 60_000) })).toMatchObject({ kind: "replay", response: "current" });
  });

  it("purges rows older than 24 h in bounded batches and keeps fresh ones", async () => {
    const now = new Date("2026-12-09T00:00:00Z");
    const count = async () => (await db.select().from(t.idempotencyKeys).where(eq(t.idempotencyKeys.scope, "u2"))).length;
    for (let i = 0; i < 3; i++) await claimIdempotency(db, { scope: "u2", route: "POST /api/y", key: `old-key-${i}`, bodyHash: "h", now: new Date(now.getTime() - 25 * 3600_000) });
    await claimIdempotency(db, { scope: "u2", route: "POST /api/y", key: "fresh-key-0", bodyHash: "h", now: new Date(now.getTime() - 23 * 3600_000) });
    expect(await purgeIdempotency(db, now, 2)).toBe(2);
    await purgeIdempotency(db, now, 2);
    expect(await count()).toBe(1); // only the 23 h old row is left
    expect(await purgeIdempotency(db, now, 2)).toBe(0);
  });
});

describe("decidingEvent", () => {
  it("picks the same step traceFacts names, by id, even in long chains with same-minute events", () => {
    const base = Date.parse("2026-12-08T04:30:00Z");
    const ev = (i: number, outcome: TraceEvent["outcome"], ms = i * 1000): TraceEvent => ({ id: `e${String(i).padStart(3, "0")}`, at: new Date(base + ms).toISOString(), actorKind: "user", action: "assignment.create", outcome });
    const cases: TraceEvent[][] = [
      [ev(1, "ok"), ev(2, "denied"), ev(3, "ok"), ev(4, "skipped")],
      [ev(1, "ok"), ev(2, "ok")],
      [...Array.from({ length: 40 }, (_, i) => ev(i, i === 5 ? "failed" : i === 37 ? "skipped" : "ok", 0))], // all in one millisecond
      [ev(9, "denied", 0), ev(1, "denied", 0)], // tie broken by id
    ];
    for (const events of cases) {
      const f = traceFacts(events);
      const d = decidingEvent(events)!;
      expect(`${f.steps[f.decidingIndex]!.outcome}`).toBe(d.outcome);
      const kept = f.steps.filter((x, i) => i <= f.decidingIndex && x.outcome === d.outcome).length;
      const inFull = [...events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id!.localeCompare(b.id!)).filter((e) => e.outcome === d.outcome);
      expect(inFull.at(-1)!.id).toBe(d.id); // the last of that outcome in the full list
      expect(kept).toBeGreaterThan(0);
    }
  });
});

