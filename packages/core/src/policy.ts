// The single authorization function. Pure, no I/O, so it is cheap to test exhaustively.
// Rule order: tenant, role, relationship. Any "no" is a deny with a reason for the audit log.

export type Role = "admin" | "teacher" | "student" | "guardian";

export type Actor = {
  userId: string;
  schoolId: string;
  role: Role;
  classIds?: string[]; // teacher: classes they teach
  studentId?: string; // student: their own record
  childIds?: string[]; // guardian: linked and opted-in children
};

export type Resource = { schoolId: string; classId?: string; studentId?: string };

export const ACTIONS = [
  "school.configure", "teacher.invite", "student.invite", "roster.import", "policy.upload",
  "assignment.create", "assignment.approve", "assignment.cancel",
  "feedback.send", "work.submit", "work.report", "progress.view", "audit.read",
  "tracker.view", "tracker.checkin", "cover.request", "cover.assign",
] as const;
export type Action = (typeof ACTIONS)[number];

type Scope = "school" | "class" | "self" | "child";
const GRANTS: Record<Role, Partial<Record<Action, Scope>>> = {
  admin: {
    "school.configure": "school", "teacher.invite": "school", "student.invite": "school", "roster.import": "school",
    "policy.upload": "school", "assignment.create": "school", "assignment.approve": "school", "assignment.cancel": "school",
    "progress.view": "school", "audit.read": "school", "tracker.view": "school", "cover.assign": "school",
  },
  teacher: {
    "student.invite": "class", "roster.import": "class", "assignment.create": "class", "assignment.approve": "class",
    "assignment.cancel": "class", "feedback.send": "class", "progress.view": "class", "audit.read": "class",
    "tracker.view": "school", "tracker.checkin": "self", "cover.request": "self",
  },
  student: { "work.submit": "self", "work.report": "self", "progress.view": "self" },
  guardian: { "progress.view": "child" },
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
    case "self":
      if (actor.role === "teacher") return resource.studentId ? { allow: false, reason: "not_self" } : { allow: true };
      if (resource.studentId && resource.studentId === actor.studentId) return { allow: true };
      return { allow: false, reason: "not_self" };
    case "child":
      if (resource.studentId && actor.childIds?.includes(resource.studentId)) return { allow: true };
      return { allow: false, reason: "not_your_child" };
  }
}
