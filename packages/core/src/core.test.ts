import { describe, expect, it } from "vitest";
import { can, next, WORK, ASSIGNMENT, IllegalTransition, type Actor } from "./index";

const teacher: Actor = { userId: "t1", schoolId: "s1", role: "teacher", classIds: ["7b"] };
const student: Actor = { userId: "u1", schoolId: "s1", role: "student", studentId: "st1" };
const guardian: Actor = { userId: "g1", schoolId: "s1", role: "guardian", childIds: ["st1"] };

describe("can()", () => {
  it("denies cross-school before anything else", () => {
    expect(can({ ...teacher }, "assignment.create", { schoolId: "s2", classId: "7b" })).toEqual({ allow: false, reason: "cross_school" });
  });
  it("teacher only acts on own class", () => {
    expect(can(teacher, "assignment.create", { schoolId: "s1", classId: "7b" }).allow).toBe(true);
    expect(can(teacher, "assignment.create", { schoolId: "s1", classId: "8a" })).toEqual({ allow: false, reason: "not_your_class" });
  });
  it("student sees only self", () => {
    expect(can(student, "progress.view", { schoolId: "s1", studentId: "st1" }).allow).toBe(true);
    expect(can(student, "progress.view", { schoolId: "s1", studentId: "st2" }).allow).toBe(false);
    expect(can(student, "assignment.create", { schoolId: "s1", classId: "7b" })).toEqual({ allow: false, reason: "role_lacks_action" });
  });
  it("guardian sees only linked child", () => {
    expect(can(guardian, "progress.view", { schoolId: "s1", studentId: "st1" }).allow).toBe(true);
    expect(can(guardian, "progress.view", { schoolId: "s1", studentId: "st9" })).toEqual({ allow: false, reason: "not_your_child" });
  });
});

describe("state machines", () => {
  it("walks the happy path", () => {
    expect(next(ASSIGNMENT, "draft", "submit")).toBe("pending_approval");
    expect(next(WORK, "blocked", "submit")).toBe("submitted");
    expect(next(WORK, "revision_requested", "resubmit")).toBe("submitted");
  });
  it("throws on illegal moves", () => {
    expect(() => next(WORK, "completed", "submit")).toThrow(IllegalTransition);
    expect(() => next(ASSIGNMENT, "draft", "approve")).toThrow(IllegalTransition);
  });
});

import { ForbiddenError, UpstreamError, toProblem, isRetryable } from "./errors";
describe("errors", () => {
  it("maps typed errors to problem bodies without internals", () => {
    const p = toProblem(new ForbiddenError("not your class"), "c1");
    expect(p.status).toBe(403);
    expect(p.body).toMatchObject({ code: "forbidden", correlationId: "c1" });
    expect(toProblem(new Error("db password=x"), "c2").body.title).toBe("Something went wrong");
  });
  it("decides retries", () => {
    expect(isRetryable(new UpstreamError("telegram 502"))).toBe(true);
    expect(isRetryable(new ForbiddenError("no"))).toBe(false);
    expect(isRetryable(new Error("network"))).toBe(true);
  });
});

describe("phase 1 permissions", () => {
  const coord: Actor = { userId: "c1", schoolId: "s1", role: "coordinator", classIds: ["7b"], teacherIds: ["t1"] };
  const t1: Actor = { userId: "t1", schoolId: "s1", role: "teacher", classIds: ["7b"] };
  const stu: Actor = { userId: "u1", schoolId: "s1", role: "student", studentId: "st1", classIds: ["7b"] };
  it("keeps student and teacher attendance apart", () => {
    expect(can(t1, "attendance.student.mark", { schoolId: "s1", classId: "7b" }).allow).toBe(true);
    expect(can(t1, "attendance.student.mark", { schoolId: "s1", classId: "8a" }).allow).toBe(false);
    expect(can(t1, "attendance.teacher.mark", { schoolId: "s1", teacherId: "t1" }).allow).toBe(false);
    expect(can(coord, "attendance.teacher.mark", { schoolId: "s1", teacherId: "t1" }).allow).toBe(true);
    expect(can(coord, "attendance.teacher.mark", { schoolId: "s1", teacherId: "t9" })).toEqual({ allow: false, reason: "not_your_staff" });
    expect(can(coord, "attendance.student.mark", { schoolId: "s1", classId: "7b" }).allow).toBe(false);
  });
  it("lets a teacher see only their own teacher attendance", () => {
    expect(can(t1, "attendance.teacher.view", { schoolId: "s1", teacherId: "t1" }).allow).toBe(true);
    expect(can(t1, "attendance.teacher.view", { schoolId: "s1", teacherId: "t2" }).allow).toBe(false);
  });
  it("scopes doubts and notes", () => {
    expect(can(stu, "doubt.create", { schoolId: "s1", studentId: "st1" }).allow).toBe(true);
    expect(can(stu, "doubt.view", { schoolId: "s1", studentId: "st2" }).allow).toBe(false);
    expect(can(stu, "doubt.respond", { schoolId: "s1", classId: "7b" }).allow).toBe(false);
    expect(can(t1, "doubt.schedule", { schoolId: "s1", classId: "7b" }).allow).toBe(true);
    expect(can(stu, "notes.view", { schoolId: "s1", classId: "7b" }).allow).toBe(true);
    expect(can(stu, "notes.view", { schoolId: "s1", classId: "8a" }).allow).toBe(false);
    expect(can(t1, "lesson.complete", { schoolId: "s1", classId: "8a" }).allow).toBe(false);
  });
});

describe("Phase 2 test and result grants", () => {
  const coord: Actor = { userId: "c1", schoolId: "s1", role: "coordinator", classIds: ["7b"] };
  const admin: Actor = { userId: "a1", schoolId: "s1", role: "admin" };
  it("lets only the class's teacher create, publish, review and release", () => {
    for (const a of ["test.create", "test.publish", "result.review", "result.release"] as const) {
      expect(can(teacher, a, { schoolId: "s1", classId: "7b" }).allow).toBe(true);
      expect(can(teacher, a, { schoolId: "s1", classId: "8a" })).toEqual({ allow: false, reason: "not_your_class" });
      expect(can(admin, a, { schoolId: "s1", classId: "7b" })).toEqual({ allow: false, reason: "role_lacks_action" });
      expect(can(coord, a, { schoolId: "s1", classId: "7b" })).toEqual({ allow: false, reason: "role_lacks_action" });
      expect(can(student, a, { schoolId: "s1", classId: "7b", studentId: "st1" })).toEqual({ allow: false, reason: "role_lacks_action" });
      expect(can(guardian, a, { schoolId: "s1", studentId: "st1" })).toEqual({ allow: false, reason: "role_lacks_action" });
    }
  });
  it("scopes result.view to self, child, class and school", () => {
    expect(can(student, "result.view", { schoolId: "s1", studentId: "st1" }).allow).toBe(true);
    expect(can(student, "result.view", { schoolId: "s1", studentId: "st2" }).allow).toBe(false);
    expect(can(guardian, "result.view", { schoolId: "s1", studentId: "st1" }).allow).toBe(true);
    expect(can(guardian, "result.view", { schoolId: "s1", studentId: "st9" })).toEqual({ allow: false, reason: "not_your_child" });
    expect(can(teacher, "result.view", { schoolId: "s1", classId: "7b" }).allow).toBe(true);
    expect(can(teacher, "result.view", { schoolId: "s1", classId: "8a" }).allow).toBe(false);
    expect(can(coord, "result.view", { schoolId: "s1", classId: "7b" }).allow).toBe(true);
    expect(can(coord, "result.view", { schoolId: "s1", classId: "8a" }).allow).toBe(false);
    expect(can(admin, "result.view", { schoolId: "s1", classId: "8a" }).allow).toBe(true);
    expect(can(admin, "result.view", { schoolId: "s2", classId: "8a" })).toEqual({ allow: false, reason: "cross_school" });
  });
});

