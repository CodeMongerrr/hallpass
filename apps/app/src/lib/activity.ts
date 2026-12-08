import type { AuditEvent } from "../../worker/api/types";

type ActivityInput = Pick<AuditEvent, "action" | "actorKind" | "outcome"> & { actorName?: string | null; detail?: unknown };

const words = {
  "school.register": ["set up the school", "set up the school"],
  "grade.create": ["added a grade", "add a grade"],
  "class.create": ["created a class", "create a class"],
  "class.add_teacher": ["added someone to a class", "add someone to a class"],
  "roster.import": ["imported the roster", "import the roster"],
  "policy.published": ["published the reminder policy", "publish the reminder policy"],
  "attendance.save": ["recorded attendance", "record attendance"],
  "attendance.student.mark": ["recorded student attendance", "record student attendance"],
  "attendance.teacher.mark": ["recorded staff attendance", "record staff attendance"],
  "attendance.student.view": ["opened student attendance", "open student attendance"],
  "attendance.teacher.view": ["opened staff attendance", "open staff attendance"],
  "attendance.teacher.leave": ["recorded staff leave", "record staff leave"],
  "invite.create": ["created an invitation", "create an invitation"],
  "invite.redeem": ["accepted an invitation", "accept an invitation"],
  "assignment.create": ["created an assignment", "create an assignment"],
  "assignment.approve": ["approved an assignment", "approve an assignment"],
  "assignment.cancel": ["cancelled an assignment", "cancel an assignment"],
  "assignment.published": ["published an assignment", "publish an assignment"],
  "work.report": ["shared a progress update", "share a progress update"],
  "work.submit": ["handed in work", "hand in work"],
  "progress.view": ["opened schoolwork", "open schoolwork"],
  "feedback.send": ["shared feedback", "share feedback"],
  "reminder.sweep": ["checked for reminders", "check for reminders"],
  "reminder.sent": ["sent a reminder", "send a reminder"],
  "reminder.deferred": ["held a reminder until quiet hours ended", "hold a reminder"],
  "reminder.decided": ["decided on a reminder", "decide on a reminder"],
  "reminder.suppressed": ["held back a reminder that was no longer needed", "hold back a reminder"],
  "reminder.approve": ["approved a message to a family", "approve a message to a family"],
  "reminder.skip": ["chose not to message a family", "skip a message to a family"],
  "model.fallback": ["used a plain version when the model didn't answer", "use the model"],
  "timetable.import": ["imported a timetable", "import a timetable"],
  "cover.assign": ["assigned cover for a lesson", "assign cover for a lesson"],
  "cover.request": ["requested cover for a lesson", "request cover for a lesson"],
  "cover.cancel": ["cancelled a cover request", "cancel a cover request"],
  "lesson.open": ["opened a lesson", "open a lesson"],
  "lesson.complete": ["marked a lesson complete", "mark a lesson complete"],
  "notes.share": ["shared lesson notes", "share lesson notes"],
  "doubt.create": ["asked for help", "ask for help"],
  "doubt.respond": ["replied to a help request", "reply to a help request"],
  "doubt.group": ["grouped help requests", "group help requests"],
  "room.create": ["added a room", "add a room"],
  "room.update": ["updated a room", "update a room"],
  "room.delete": ["removed a room", "remove a room"],
  "building.create": ["added a building", "add a building"],
  "building.update": ["updated a building", "update a building"],
  "building.delete": ["removed a building", "remove a building"],
  "tracker.checkin": ["checked in", "check in"],
  "tracker.history": ["looked back at the staff map", "look back at the staff map"],
  "audit.read": ["opened school activity", "open school activity"],
  "model_failure": ["processed a request", "process a request"],
  "auth.sign_in": ["signed in", "sign in"],
  "brief.create": ["started a brief for review", "start a brief"],
  "brief.read": ["read the brief", "read the brief"],
  "brief.update": ["answered the brief's questions", "answer the brief's questions"],
  "brief.approve": ["approved the brief", "approve the brief"],
  "brief.reject": ["set the brief aside", "set the brief aside"],
  "assignment.announced": ["announced the assignment in chat", "announce the assignment"],
  "delivery.accepted": ["handed a message to the chat app", "send a message"],
  "delivery.uncertain": ["sent a message but got no answer from the chat app", "send a message"],
  "send_failure": ["tried to send a message", "send a message"],
  "invite.accept": ["accepted an invitation", "accept an invitation"],
  "invite.revoke": ["cancelled an invitation", "cancel an invitation"],
  "user.role": ["changed someone's access", "change someone's access"],
  "student.move": ["moved a student to another class", "move a student"],
  "class.remove_teacher": ["removed a teacher from a class", "remove a teacher from a class"],
  "document.upload": ["uploaded a brief", "upload a brief"],
  "document.extract": ["read the uploaded brief", "read the uploaded brief"],
  "group.save": ["saved a student group", "save a student group"],
  "me.locale": ["changed their language", "change their language"],
  "translations.read": ["translated a child's page", "translate a child's page"],
  "tracker.location_opt_in": ["turned on location sharing", "turn on location sharing"],
  "tracker.location_ignored": ["sent a location that wasn't used", "share a location"],
} as const;

const reasons: Record<string, string> = {
  role_lacks_action: "They didn’t have access to this action.",
  not_your_class: "They didn’t have access to this class.",
  not_your_child: "They didn’t have access to this student’s information.",
  not_self: "This item was only available to the person it belongs to.",
  not_found: "The requested item was unavailable.",
  guardian_limited_view: "This information is only visible as a summary.",
  not_visible: "They didn’t have access to this item.",
  cross_school: "This item was outside the school’s records.",
  wrong_context: "This action needs to happen in a different place.",
  wrong_password: "The password didn't match.",
  illegal_transition: "The item was already at a different stage.",
  quiet_hours: "It was during the school’s quiet hours.",
};

export const activityStatus = {
  ok: { label: "Completed", tone: "go" },
  denied: { label: "Blocked", tone: "pen" },
  failed: { label: "Failed", tone: "pen" },
  skipped: { label: "Skipped", tone: "plain" },
} as const;

function details(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const count = (x: unknown): x is number => typeof x === "number" && x >= 0 && Number.isSafeInteger(x);

export function describeActivity(event: ActivityInput, className?: string) {
  const actor = event.actorKind === "user" ? event.actorName || "Someone" : "Hallpass";
  const known = Object.hasOwn(words, event.action) ? words[event.action as keyof typeof words] : undefined;
  const [past, attempt] = known ?? ["made a change", "complete an action"];
  const rosterPlace = event.action === "roster.import" && className ? ` for ${/^class\b/i.test(className) ? className : `Class ${className}`}` : "";
  const sentence = event.outcome === "ok" ? `${actor} ${past}${rosterPlace}.`
    : event.outcome === "skipped" ? `${actor} skipped a step${known ? ` while trying to ${attempt}` : ""}.`
    : `${actor} couldn’t ${attempt}${rosterPlace}.`;
  const detail = details(event.detail);
  let note: string | undefined;
  if (typeof detail.reason === "string" && Object.hasOwn(reasons, detail.reason)) note = reasons[detail.reason];
  else if (event.outcome === "ok" && event.action === "roster.import") {
    const changes = [
      count(detail.created) ? `${detail.created} ${detail.created === 1 ? "student" : "students"} added` : null,
      count(detail.merged) && detail.merged > 0 ? `${detail.merged} merged` : null,
      count(detail.skipped) && detail.skipped > 0 ? `${detail.skipped} skipped` : null,
    ].filter(Boolean);
    if (changes.length) note = `${changes.join(", ")}.`;
  } else if (event.action === "reminder.decided") {
    const d = detail.decision;
    note = d === "send" ? (typeof detail.heldUntil === "string" ? "Queued, held until quiet hours end." : "Queued to send.")
      : d === "pending_approval" ? "A message to the family is waiting for a teacher's approval."
      : d === "skip_optout" ? "There was no one to send it to in chat."
      : d === "skip_state" ? "The work was already handed in or done." : undefined;
  } else if (event.action === "reminder.suppressed") {
    note = detail.reason === "assignment_closed" ? "The assignment closed before it went out." : detail.reason === "no_consent" ? "The family hasn't agreed to messages." : "Its reason had gone by the time it was due.";
  } else if (event.action === "model.fallback") {
    const n = count(detail.count) ? detail.count : 0;
    note = detail.task === "translate" ? (event.outcome === "ok" ? `${n} ${n === 1 ? "value" : "values"} stayed in English.` : "The page stayed in English.")
      : detail.task === "insight" ? "The class summary wasn't refreshed; the last one stays." : undefined;
  } else if (event.outcome === "ok" && event.action === "brief.read") {
    note = [detail.recovered === true ? "It worked on a later try after the first read failed." : "",
      count(detail.questions) && detail.questions > 0 ? `${detail.questions} ${detail.questions === 1 ? "question" : "questions"} for the teacher before it can go out.` : ""].filter(Boolean).join(" ") || undefined;
  } else if (event.action === "delivery.uncertain") {
    note = "It will try again; if the first one did arrive, the student may see it twice.";
  } else if (event.outcome === "ok" && event.action === "policy.published" && count(detail.version)) {
    note = `Version ${detail.version} is now active.`;
  } else if (event.outcome === "denied") {
    note = "The request was blocked.";
  }
  return { sentence, note };
}

/** Which school workflow an event belongs to, for the Activity filter. */
export const WORKFLOWS = {
  briefs: "Briefs and assignments", reminders: "Reminders and messages", work: "Hand-ins and feedback", attendance: "Attendance and cover",
  help: "Help requests", lessons: "Lessons", people: "People and setup", other: "Other",
} as const;
export type Workflow = keyof typeof WORKFLOWS;
export function workflowOf(action: string): Workflow {
  const p = action.split(".")[0]!;
  if (p === "assignment" || p === "document" || p === "group") return "briefs";
  if (p === "reminder" || p === "delivery" || p === "send_failure") return "reminders";
  if (p === "brief") return "briefs";
  if (p === "auth" || p === "user" || p === "student") return "people";
  if (p === "model") return "other";
  if (p === "work" || p === "feedback" || p === "progress") return "work";
  if (p === "attendance" || p === "cover") return "attendance";
  if (p === "doubt") return "help";
  if (p === "lesson" || p === "notes") return "lessons";
  if (["school", "grade", "class", "roster", "invite", "policy", "me", "timetable"].includes(p)) return "people";
  return "other";
}

/** A status a person understands for the event that sums up a chain. */
export function statusOf(event: Pick<ActivityInput, "action" | "outcome"> & { detail?: unknown }): { label: string; tone: "go" | "pen" | "plain" | "bus" } {
  if (event.outcome === "denied") return { label: "Blocked", tone: "pen" };
  if (event.action === "delivery.uncertain") return { label: "Not confirmed", tone: "bus" };
  if (event.action === "delivery.accepted") return { label: "Sent", tone: "go" };
  if (event.outcome === "failed") return { label: "Failed", tone: "pen" };
  if (event.action === "model.fallback") return { label: "Recovered", tone: "bus" };
  if (event.action === "reminder.decided") {
    const d = details(event.detail);
    if (d.decision === "pending_approval") return { label: "Waiting for review", tone: "bus" };
    if (d.decision === "send") return typeof d.heldUntil === "string" ? { label: "Delayed", tone: "bus" } : { label: "Queued", tone: "go" };
  }
  if (event.action === "reminder.deferred") return { label: "Delayed", tone: "bus" };
  if (event.outcome === "skipped") return { label: "No action needed", tone: "plain" };
  if (event.action === "reminder.sent") return { label: "Sent", tone: "go" };
  if (event.action === "assignment.create" || event.action === "document.extract" || event.action === "brief.read" || event.action === "brief.create") return { label: "Waiting for review", tone: "bus" };
  return { label: "Completed", tone: "go" };
}
