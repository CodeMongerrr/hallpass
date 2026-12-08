// The single authorization function. Pure, no I/O, so it is cheap to test exhaustively.
// Rule order: tenant, role, relationship. Any "no" is a deny with a reason for the audit log.

export type Role = "admin" | "coordinator" | "teacher" | "student" | "guardian";

export type Actor = {
  userId: string;
  schoolId: string;
  role: Role;
  classIds?: string[]; // teacher: classes they teach; coordinator: classes in their grades; student: their class
  teacherIds?: string[]; // coordinator: teachers who teach in their grades
  studentId?: string; // student: their own record
  childIds?: string[]; // guardian: linked and opted-in children
};

export type Resource = { schoolId: string; classId?: string; studentId?: string; teacherId?: string };

export const ACTIONS = [
  "school.configure", "teacher.invite", "student.invite", "roster.import", "policy.upload",
  "assignment.create", "assignment.approve", "assignment.cancel",
  "feedback.send", "work.submit", "work.report", "progress.view", "audit.read",
  "tracker.view", "tracker.checkin", "cover.request", "cover.assign",
  // Phase 1: attendance (two subjects, separate actions), doubts, classroom understanding, lessons
  "attendance.student.mark", "attendance.student.view", "attendance.teacher.mark", "attendance.teacher.view",
  "doubt.create", "doubt.view", "doubt.respond", "doubt.schedule", "doubt.group",
  "insight.view", "lesson.complete", "notes.share", "notes.view",
  // Phase 2: tests and results. Taking a test is work.submit on the student's own work item.
  "test.create", "test.publish", "result.review", "result.release", "result.view",
] as const;
export type Action = (typeof ACTIONS)[number];

type Scope = "school" | "class" | "self" | "child" | "staff";
const GRANTS: Record<Role, Partial<Record<Action, Scope>>> = {
  admin: {
    "school.configure": "school", "teacher.invite": "school", "student.invite": "school", "roster.import": "school",
    "policy.upload": "school", "assignment.create": "school", "assignment.approve": "school", "assignment.cancel": "school",
    "progress.view": "school", "audit.read": "school", "tracker.view": "school", "cover.assign": "school",
    "attendance.student.view": "school", "attendance.teacher.mark": "school", "attendance.teacher.view": "school",
    "doubt.view": "school", "insight.view": "school", "notes.view": "school", "result.view": "school",
  },
  coordinator: {
    "progress.view": "class", "audit.read": "class", "tracker.view": "school", "cover.assign": "class",
    "attendance.student.view": "class", "attendance.teacher.mark": "staff", "attendance.teacher.view": "staff",
    "doubt.view": "class", "insight.view": "class", "notes.view": "class", "result.view": "class",
  },
  teacher: {
    "student.invite": "class", "roster.import": "class", "assignment.create": "class", "assignment.approve": "class",
    "assignment.cancel": "class", "feedback.send": "class", "progress.view": "class", "audit.read": "class",
    "tracker.view": "school", "tracker.checkin": "self", "cover.request": "self",
    "attendance.student.mark": "class", "attendance.student.view": "class", "attendance.teacher.view": "self",
    "doubt.view": "class", "doubt.respond": "class", "doubt.schedule": "class", "doubt.group": "class",
    "insight.view": "class", "lesson.complete": "class", "notes.share": "class", "notes.view": "class",
    "test.create": "class", "test.publish": "class", "result.review": "class", "result.release": "class", "result.view": "class",
  },
  student: {
    "work.submit": "self", "work.report": "self", "progress.view": "self",
    "attendance.student.view": "self", "doubt.create": "self", "doubt.view": "self", "notes.view": "class", "result.view": "self",
  },
  guardian: { "progress.view": "child", "attendance.student.view": "child", "result.view": "child" },
};

export type Decision = { allow: true } | { allow: false; reason: string };

export function can(actor: Actor, action: Action, resource: Resource): Decision {
  if (resource.schoolId !== actor.schoolId) return { allow: false, reason: "cross_school" };
  const scope = GRANTS[actor.role][action];
  if (!scope) return { allow: false, reason: "role_lacks_action" };
  switch (scope) {
    case "school":
      return { allow: true };
    case "class":
      if (resource.classId && actor.classIds?.includes(resource.classId)) return { allow: true };
      return { allow: false, reason: "not_your_class" };
    case "staff":
      if (resource.teacherId && actor.teacherIds?.includes(resource.teacherId)) return { allow: true };
      return { allow: false, reason: "not_your_staff" };
    case "self":
      if (actor.role === "teacher") {
        if (resource.studentId) return { allow: false, reason: "not_self" };
        if (resource.teacherId && resource.teacherId !== actor.userId) return { allow: false, reason: "not_self" };
        return { allow: true };
      }
      if (resource.studentId && resource.studentId === actor.studentId) return { allow: true };
      return { allow: false, reason: "not_self" };
    case "child":
      if (resource.studentId && actor.childIds?.includes(resource.studentId)) return { allow: true };
      return { allow: false, reason: "not_your_child" };
  }
}
