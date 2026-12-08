import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@hallpass/core";
import type { DB } from "@hallpass/db";
import { fixture, testDb } from "./test-db";
import { loadActor, previewInvite, redeemInvite, registerSchool, repo } from "./repo";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
beforeAll(async () => { env = await testDb(); db = env.db; await fixture(db); }, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

const as = async (userId: string, dropped: string[] = []) => repo(db, (await loadActor(db, userId))!, { correlationId: "corr-setup", dropLive: async (u) => { dropped.push(u); } });
const join = (code: string, name: string) => redeemInvite(db, { code, name, email: `${name.toLowerCase().replace(/\W/g, "")}@new.test`, passwordHash: "h", correlationId: "c" });

describe("a new school from empty to working classes", () => {
  let admin: string, c1: string, c2: string, t1: string, t2: string, s1: string, s2: string;

  it("walks the setup checklist with no seed data", async () => {
    admin = (await registerSchool(db, { schoolName: "Sunrise", adminName: "Head", email: "head@sunrise.test", passwordHash: "h", correlationId: "c" })).userId;
    const a = await as(admin);
    expect((await a.setupStatus()).steps.map((x) => [x.key, x.done])).toEqual([["classes", false], ["staff", false], ["students", false], ["invites", false]]);
    const g = await a.createGrade("Grade 6");
    c1 = (await a.createClass({ gradeId: g.id, name: "6-A" })).id;
    c2 = (await a.createClass({ gradeId: g.id, name: "6-B" })).id;
    t1 = (await join((await a.createInvite({ role: "teacher", classId: c1 })).code, "Teacher One")).userId;
    t2 = (await join((await a.createInvite({ role: "teacher", classId: c2 })).code, "Teacher Two")).userId;
    await a.addTeacher(c2, { teacherId: t1 }); // across both classes
    await a.rosterCommit(c1, [{ name: "Asha Rao", decision: "new" }]);
    await a.rosterCommit(c2, [{ name: "Ben Paul", decision: "new" }]);
    [s1, s2] = [(await a.listStudents(c1))[0]!.id, (await a.listStudents(c2))[0]!.id];
    await join((await a.createInvite({ role: "student", studentId: s1 })).code, "Asha");
    await join((await a.createInvite({ role: "student", studentId: s2 })).code, "Ben");
    const g1 = await join((await (await as(t1)).createInvite({ role: "guardian", studentId: s1 })).code, "Asha Parent");
    expect(await a.setupStatus()).toMatchObject({ complete: true });
    expect((await loadActor(db, t1))!.classIds!.sort()).toEqual([c1, c2].sort());
    expect((await loadActor(db, g1.userId))!.childIds).toEqual([s1]);
  });

  it("refuses a replayed, expired or revoked link, and a resend replaces the old one", async () => {
    const a = await as(admin);
    const used = await a.createInvite({ role: "guardian", studentId: s2 });
    await join(used.code, "Ben Parent");
    await expect(join(used.code, "Someone Else")).rejects.toThrow(NotFoundError);
    const first = await a.createInvite({ role: "student", studentId: s2 });
    const second = await a.createInvite({ role: "student", studentId: s2 }); // resend
    await expect(join(first.code, "Old Link")).rejects.toThrow(NotFoundError);
    const toRevoke = (await a.listInvites({ state: "pending" })).find((r) => r.studentId === s2)!;
    expect(toRevoke).toMatchObject({ role: "student", studentName: "Ben Paul", className: "6-B" });
    expect(JSON.stringify(toRevoke)).not.toContain(second.code);
    expect((await a.revokeInvite(toRevoke.id)).state).toBe("revoked");
    await expect(join(second.code, "Revoked Link")).rejects.toThrow(NotFoundError);
    await expect(a.revokeInvite(toRevoke.id)).rejects.toThrow(ConflictError);
    const late = await a.createInvite({ role: "teacher", classId: c1 });
    await expect(redeemInvite(db, { code: late.code, name: "Late", email: "late@new.test", passwordHash: "h", correlationId: "c", now: new Date(Date.now() + 73 * 3600_000) })).rejects.toThrow(NotFoundError);
    expect(await previewInvite(db, second.code)).toEqual({ valid: false, message: expect.stringMatching(/new one/) });
    expect(await previewInvite(db, late.code)).toMatchObject({ valid: true, school: "Sunrise", role: "teacher", className: "6-A" });
    expect(await previewInvite(db, "NOSUCHCODE")).toEqual(await previewInvite(db, second.code)); // same answer for any bad code
  });

  it("lets a signed-in parent accept a second child, and refuses a link for another account", async () => {
    const a = await as(admin);
    const parent = (await loadActor(db, (await join((await a.createInvite({ role: "guardian", studentId: s1 })).code, "Two Kids Parent")).userId))!;
    const second = await a.createInvite({ role: "guardian", studentId: s2 });
    const dropped: string[] = [];
    expect(await (await as(parent.userId, dropped)).acceptInvite(second.code)).toMatchObject({ role: "guardian", studentId: s2 });
    expect((await loadActor(db, parent.userId))!.childIds!.sort()).toEqual([s1, s2].sort());
    expect(dropped).toEqual([parent.userId]); // their open screens reconnect with both children
    const forStudent = await a.createInvite({ role: "student", studentId: s1 });
    await expect((await as(parent.userId)).acceptInvite(forStudent.code)).rejects.toThrow(ValidationError);
    await expect((await as("tA")).acceptInvite(forStudent.code)).rejects.toThrow(ValidationError); // another school's teacher
  });

  it("moves a student and removes a teacher with a preview first, and scopes change at once", async () => {
    const a = await as(admin);
    const preview = await a.moveStudent(s1, { classId: c2, preview: true });
    expect(preview.loses).toEqual([]); // Teacher One teaches both classes
    expect(preview.gains.map((x) => x.name)).toEqual(["Teacher Two"]);
    expect((await (await as(t2)).listStudents(c2)).map((x) => x.id)).not.toContain(s1); // preview changed nothing
    const dropped: string[] = [];
    await (await as(admin, dropped)).moveStudent(s1, { classId: c2 });
    expect((await (await as(t2)).listStudents(c2)).map((x) => x.id)).toContain(s1);
    expect(dropped.length).toBeGreaterThan(0);

    const draft = await (await as(t2)).createAssignment({ classId: c2, title: "Unfinished draft", instructions: "x", dueAt: "2027-01-20T10:00:00+05:30" });
    const rm = await a.removeTeacher(c2, t2, { preview: true });
    expect(rm).toMatchObject({ loses: [{ name: "Teacher Two" }], pending: [{ id: draft.id, goesTo: "the class's other teachers" }] });
    await a.removeTeacher(c2, t2, {});
    await expect((await as(t2)).listStudents(c2)).rejects.toThrow(ForbiddenError);
    expect((await (await as(t1)).getAssignment(draft.id)).id).toBe(draft.id); // the draft stays with the class
  });

  it("never lets the last admin step down, and only admins change roles and access", async () => {
    const a = await as(admin);
    await expect(a.setRole(admin, "teacher")).rejects.toThrow(/another admin/);
    await a.setRole(t1, "admin");
    await a.setRole(admin, "teacher"); // now there is a successor
    await expect((await as(t2)).setRole(t2, "admin")).rejects.toThrow(ForbiddenError);
    await expect((await as(t2)).moveStudent(s2, { classId: c1 })).rejects.toThrow(ForbiddenError);
    await expect((await as(t2)).setupStatus()).rejects.toThrow(ForbiddenError);
  });
});
