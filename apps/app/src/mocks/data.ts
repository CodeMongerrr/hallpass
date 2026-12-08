// Seeded mock data so every screen opens mid-use. Times are relative to page load.
import type {
  Assignment, AuditEvent, Building, Checkin, ClassRow, CostDay, CoverNeed, Feedback, Guardian, Policy, Proposal,
  AssignmentInsight, AttendanceRow, ClassNote, Lesson, InsightGroup, InsightPayload, DeadItem, Doubt, StoredDoubtMessage, Room, RosterImport, School, Student, Submission, Teacher, TimetableSlot, WorkItem, WorkState,
} from "./types";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const NOW = Date.now();
const today = (h: number, m = 0) => { const d = new Date(NOW); d.setHours(h, m, 0, 0); return d.getTime(); };

// Tiny deterministic PRNG so the mock school looks the same on every load.
let seed = 7;
const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;

export const school: School = { id: "sch_greenfield", name: "Greenfield Public School", timezone: "Asia/Kolkata", agentPaused: false };

export const teachers: Teacher[] = [
  { id: "t_rao", name: "Anjali Rao", initials: "AR", subjects: ["Science"], coverThisWeek: 1, buildingId: "b_main" },
  { id: "t_iyer", name: "Vikram Iyer", initials: "VI", subjects: ["Maths"], coverThisWeek: 0, buildingId: "b_main" },
  { id: "t_sheikh", name: "Fatima Sheikh", initials: "FS", subjects: ["English"], coverThisWeek: 2, buildingId: "b_main" },
  { id: "t_menon", name: "Arjun Menon", initials: "AM", subjects: ["Social"], coverThisWeek: 0, buildingId: "b_main" },
  { id: "t_nair", name: "Priya Nair", initials: "PN", subjects: ["Hindi"], coverThisWeek: 1, buildingId: "b_main" },
  { id: "t_das", name: "Rohan Das", initials: "RD", subjects: ["Computer", "Maths"], coverThisWeek: 0, buildingId: "b_lab" },
  { id: "t_reddy", name: "Kavya Reddy", initials: "KR", subjects: ["Maths", "Science"], coverThisWeek: 3, buildingId: "b_lab" },
  { id: "t_khan", name: "Sameer Khan", initials: "SK", subjects: ["PE"], coverThisWeek: 0, buildingId: "b_lab" },
];

export const classes: ClassRow[] = [
  { id: "c_7a", name: "7-A", grade: "Grade 7", joinCode: "GRN-7A-41", studentCount: 31, linkedCount: 27, telegramLinked: true, teacherIds: ["t_rao", "t_iyer", "t_sheikh"] },
  { id: "c_7b", name: "7-B", grade: "Grade 7", joinCode: "GRN-7B-18", studentCount: 14, linkedCount: 12, telegramLinked: true, teacherIds: ["t_rao", "t_reddy", "t_sheikh", "t_nair"] },
  { id: "c_8a", name: "8-A", grade: "Grade 8", joinCode: "GRN-8A-73", studentCount: 29, linkedCount: 29, telegramLinked: true, teacherIds: ["t_iyer", "t_menon", "t_das"] },
  { id: "c_8b", name: "8-B", grade: "Grade 8", joinCode: "GRN-8B-05", studentCount: 30, linkedCount: 11, telegramLinked: false, teacherIds: ["t_reddy", "t_menon", "t_nair"] },
];

export const SUBJECTS = ["Maths", "Science", "English", "Social", "Hindi", "Computer"] as const;

const names7b = [
  "Aarav Sharma", "Diya Patel", "Ishaan Gupta", "Meera Krishnan", "Kabir Singh", "Ananya Bose", "Reyansh Kumar",
  "Saanvi Joshi", "Vihaan Rao", "Tara Fernandes", "Arjun Pillai", "Zoya Mirza", "Nikhil Verma", "Riya Desai",
];
export const students: Student[] = names7b.map((name, i) => ({
  id: `s_${i}`, classId: "c_7b", name, linked: i !== 6 && i !== 12, guardianIds: i === 0 || i === 1 ? ["g_sharma"] : [`g_${i}`],
}));
// Aarav and Diya are cousins under one guardian for the demo of "linked children only".
students[1]!.name = "Diya Sharma";

export const guardians: Guardian[] = [
  { id: "g_sharma", name: "Neha Sharma", phone: "+91 98450 11223", locale: "hi", digestTime: "19:30", quiet: false, childIds: ["s_0", "s_1"] },
];

const a = (id: string, classId: string, subject: string, title: string, dueInH: number, instructions = ""): Assignment =>
  ({ id, classId, subject, title, instructions, dueAt: NOW + dueInH * HOUR, state: "published", createdBy: subject === "Science" ? "t_rao" : "t_reddy" });

export const assignments: Assignment[] = [
  a("a_photo", "c_7b", "Science", "Photosynthesis lab report", 30, "Write up the leaf-starch experiment: aim, method, observations, conclusion. One page. Include the iodine test photo."),
  a("a_frac", "c_7b", "Maths", "Fractions worksheet 4B", 6, "Questions 1 to 12 on page 58. Show working for 9 to 12."),
  a("a_poem", "c_7b", "English", "Poem recitation recording", 54, "Record yourself reading 'The Road Not Taken'. Under two minutes."),
  a("a_hindi", "c_7b", "Hindi", "Nibandh: Mera Vidyalaya", -20, "200 words. Neat handwriting, photo is fine."),
  a("a_map", "c_7a", "Social", "Rivers of India map", 50),
  a("a_alg", "c_8a", "Maths", "Linear equations set 3", 28),
  a("a_code", "c_8a", "Computer", "Scratch maze game", 76),
  a("a_ess", "c_8b", "English", "Persuasive essay draft", -4),
  { ...a("a_draft", "c_7b", "Science", "Food chains poster", 120), state: "pending_approval" },
];

const states: WorkState[] = ["assigned", "in_progress", "blocked", "submitted", "revision_requested", "completed"];
const blockedReasons = [
  "Stuck on Q9, does not know how to find a common denominator",
  "No iodine at home, asked if a photo from class is OK",
  "Phone mic not working, asked to type instead",
  "Did not understand 'conclusion' section",
];
export const workItems: WorkItem[] = [];
for (const as of assignments.filter((x) => x.classId === "c_7b" && x.state === "published")) {
  students.forEach((s, i) => {
    let state: WorkState = as.id === "a_hindi" ? pick(["completed", "completed", "submitted", "assigned", "revision_requested"] as const) : pick(states);
    if (s.id === "s_0" && as.id === "a_frac") state = "in_progress";
    if (s.id === "s_0" && as.id === "a_photo") state = "revision_requested";
    if (s.id === "s_1" && as.id === "a_frac") state = "blocked";
    workItems.push({
      id: `w_${as.id}_${i}`, assignmentId: as.id, studentId: s.id, state,
      blockedReason: state === "blocked" ? (s.id === "s_1" ? blockedReasons[0] : pick(blockedReasons)) : undefined,
      lastActivityAt: NOW - Math.floor(rand() * 26 * HOUR),
    });
  });
}

export const submissions: Submission[] = workItems
  .filter((w) => w.state === "submitted" || w.state === "revision_requested" || w.state === "completed")
  .map((w, i) => ({
    id: `sub_${i}`, workItemId: w.id, attempt: w.state === "revision_requested" ? 1 : 1, at: w.lastActivityAt,
    kind: w.assignmentId === "a_poem" ? "voice" : w.assignmentId === "a_hindi" ? "photo" : i % 3 === 0 ? "pdf" : "text",
    fileName: w.assignmentId === "a_hindi" ? "nibandh_page1.jpg" : i % 3 === 0 ? "lab_report.pdf" : undefined,
    transcript: w.assignmentId === "a_poem" ? "Two roads diverged in a yellow wood, and sorry I could not travel both..." : undefined,
    text: w.assignmentId === "a_photo"
      ? "Aim: to show that leaves need light to make starch. Method: we covered half a leaf with foil for two days, then boiled it and added iodine. Observations: the uncovered part turned blue-black. Conclusion: light is needed."
      : w.assignmentId === "a_frac" ? "Q1 3/4, Q2 5/6, Q3 1 1/2 ... Q9 working attached." : undefined,
  }));

export const feedback: Feedback[] = submissions
  .filter((s) => workItems.find((w) => w.id === s.workItemId)?.state !== "submitted")
  .map((s, i) => {
    const w = workItems.find((x) => x.id === s.workItemId)!;
    const rev = w.state === "revision_requested";
    return {
      id: `fb_${i}`, submissionId: s.id, teacherId: w.assignmentId === "a_hindi" ? "t_nair" : "t_rao",
      decision: rev ? "revision" : "complete",
      body: rev ? "Good method. Your conclusion needs one more line: what does the blue-black colour tell us? Add it and resend." : "Clear and complete. Well done.",
      at: s.at + 3 * HOUR,
    };
  });

export const proposals: Proposal[] = [
  {
    id: "p_poster", correlationId: "cor_8f2c1a", intent: "create_assignment", source: "document", documentName: "Food chains poster brief.pdf",
    classId: "c_7b", requestedBy: "t_rao", state: "needs_clarification", createdAt: NOW - 25 * MIN,
    documentText:
      "GRADE 7 SCIENCE: FOOD CHAINS POSTER\n\nMake an A3 poster showing a food chain from a habitat near your home. Show at least four organisms and label each as producer, primary consumer, secondary consumer or decomposer.\n\nWork in pairs if you like. Bring the poster to class by next Monday.\n\nMarks: accuracy 5, labels 3, presentation 2.\n\nExtra credit: add one way humans disturb this chain.",
    fields: [
      { key: "title", label: "Title", value: "Food chains poster", confidence: 0.97, sourceQuote: "FOOD CHAINS POSTER" },
      { key: "subject", label: "Subject", value: "Science", confidence: 0.99, sourceQuote: "GRADE 7 SCIENCE" },
      { key: "class", label: "Class", value: "7-B", confidence: 0.62, sourceQuote: "GRADE 7" },
      { key: "due", label: "Due", value: "Mon 14 Dec, start of class", confidence: 0.71, sourceQuote: "by next Monday" },
      { key: "instructions", label: "Instructions", value: "A3 poster of a local food chain with at least four organisms, each labelled by role.", confidence: 0.93, sourceQuote: "Show at least four organisms and label each as producer, primary consumer, secondary consumer or decomposer." },
      { key: "grouping", label: "Grouping", value: "Pairs allowed", confidence: 0.88, sourceQuote: "Work in pairs if you like." },
      { key: "rubric", label: "Marks", value: "Accuracy 5, labels 3, presentation 2", confidence: 0.95, sourceQuote: "Marks: accuracy 5, labels 3, presentation 2." },
    ],
    questions: [
      { id: "q1", question: "The brief says Grade 7. Is this for 7-B only, or 7-A too?", options: ["7-B only", "7-A and 7-B"] },
      { id: "q2", question: "Does extra credit count toward the 10 marks?", options: ["Yes, up to 10", "No, it's separate", "Leave it out"] },
    ],
  },
];

export const rosterImport: RosterImport = {
  id: "ri_1", fileName: "grade8_roster_dec.xlsx", total: 59, clean: 55,
  conflicts: [
    { id: "rc1", reason: "Same name and guardian phone, different spelling",
      incoming: { name: "Aditya Kulkarni", className: "8-B", guardianName: "Sunita Kulkarni", guardianPhone: "+91 98861 44120" },
      existing: { studentId: "s_x1", name: "Aditya Kulkarny", className: "8-B", guardianName: "Sunita Kulkarni", guardianPhone: "+91 98861 44120" } },
    { id: "rc2", reason: "Same name in a different class",
      incoming: { name: "Rahul Mehta", className: "8-A", guardianName: "Deepak Mehta", guardianPhone: "+91 99000 31877" },
      existing: { studentId: "s_x2", name: "Rahul Mehta", className: "8-B", guardianName: "Kiran Mehta", guardianPhone: "+91 97411 02290" } },
    { id: "rc3", reason: "Guardian phone already linked to another student",
      incoming: { name: "Sneha Rao", className: "8-B", guardianName: "Lakshmi Rao", guardianPhone: "+91 98450 77812" },
      existing: { studentId: "s_x3", name: "Sanjay Rao", className: "8-A", guardianName: "Lakshmi Rao", guardianPhone: "+91 98450 77812" } },
    { id: "rc4", reason: "Same name and class, no phone on new row",
      incoming: { name: "Fatima Noor", className: "8-A", guardianName: "", guardianPhone: "" },
      existing: { studentId: "s_x4", name: "Fatima Noor", className: "8-A", guardianName: "Imran Noor", guardianPhone: "+91 90080 55621" } },
  ],
};

const basePolicy: Omit<Policy, "version" | "createdAt" | "createdBy" | "note"> = {
  quietStart: "21:00", quietEnd: "07:00",
  ladder: [
    { after: "T-24h", to: "student", channel: "telegram_dm" },
    { after: "T+0", to: "student", channel: "telegram_dm" },
    { after: "T+24h", to: "teacher", channel: "telegram_dm" },
    { after: "T+48h", to: "guardian", channel: "telegram_dm" },
  ],
  approvals: { documentParse: true, bulkMessage: true, guardianEscalation: true, coverPlan: true },
  guardianGrades: false,
};
export const policies: Policy[] = [
  { ...basePolicy, version: 3, createdAt: NOW - 2 * DAY, createdBy: "Coordinator Meena Joshi", note: "Quiet hours start at 21:00 during exams", quietStart: "21:00" },
  { ...basePolicy, version: 2, createdAt: NOW - 19 * DAY, createdBy: "Coordinator Meena Joshi", note: "Guardians reached only after 48h overdue", quietStart: "21:30" },
  { ...basePolicy, version: 1, createdAt: NOW - 40 * DAY, createdBy: "Principal Suresh Babu", note: "First policy", quietStart: "22:00", ladder: basePolicy.ladder.slice(0, 3) },
];

const ev = (correlationId: string, minsAgo: number, actorKind: AuditEvent["actorKind"], actorName: string, action: string, outcome: AuditEvent["outcome"], extra: Partial<AuditEvent> = {}): AuditEvent =>
  ({ id: `${correlationId}_${minsAgo}_${action}`, correlationId, at: NOW - minsAgo * MIN, actorKind, actorName, action, outcome, ...extra });
export const audit: AuditEvent[] = [
  ev("cor_8f2c1a", 26, "user", "Anjali Rao", "telegram.message.received", "ok", { channel: "telegram", detail: "PDF forwarded in DM: Food chains poster brief.pdf", resource: "document:doc_91" }),
  ev("cor_8f2c1a", 26, "system", "inbound queue", "inbound.deduped", "ok", { channel: "queue", detail: "update_id 88123410 first seen", latencyMs: 4 }),
  ev("cor_8f2c1a", 26, "system", "ParseDocument", "document.to_markdown", "ok", { channel: "queue", latencyMs: 1820, detail: "1 page, 512 chars" }),
  ev("cor_8f2c1a", 25, "agent", "extract_brief v4", "ai.extract", "ok", { latencyMs: 2310, costUsd: 0.0041, detail: "7 fields, 2 open questions; lowest confidence: class 0.62" }),
  ev("cor_8f2c1a", 25, "system", "policy", "can(teacher, assignment.create, 7-B)", "ok", { detail: "teacher of 7-B" }),
  ev("cor_8f2c1a", 25, "agent", "Hallpass", "proposal.created", "ok", { resource: "proposal:p_poster", detail: "Waiting on 2 answers before approval" }),
  ev("cor_8f2c1a", 25, "system", "outbox", "telegram.send", "ok", { channel: "telegram", detail: "DM to Anjali Rao: 2 questions with buttons", latencyMs: 310 }),

  ev("cor_31aa07", 58, "user", "Zoya Mirza", "telegram.message.received", "ok", { channel: "telegram", detail: "Group 7-B: 'here is my fractions answers' + photo" }),
  ev("cor_31aa07", 58, "system", "policy", "wrong_context.submission_in_group", "denied", { detail: "Submissions go to DM; group post removed" }),
  ev("cor_31aa07", 58, "system", "outbox", "telegram.deleteMessage", "ok", { channel: "telegram", latencyMs: 220 }),
  ev("cor_31aa07", 57, "agent", "Hallpass", "submission.received", "ok", { resource: "work_item:w_a_frac_11", detail: "Moved to DM, receipt sent" }),

  ev("cor_c90d12", 140, "system", "cron */15", "reminder.sweep", "ok", { channel: "cron", detail: "42 work items checked, policy v3" }),
  ev("cor_c90d12", 140, "system", "reminders", "reminder.skip_quiet", "skipped", { detail: "Guardian Neha Sharma in quiet mode until 07:00" }),
  ev("cor_c90d12", 140, "system", "reminders", "reminder.send", "ok", { detail: "6 student DMs (T-24h, Photosynthesis lab report)" }),
  ev("cor_c90d12", 139, "system", "outbox", "telegram.send", "failed", { channel: "telegram", detail: "429 Too Many Requests, retry in 3s" }),
  ev("cor_c90d12", 139, "system", "outbox", "telegram.send", "ok", { channel: "telegram", detail: "retry 1 ok", latencyMs: 280 }),

  ev("cor_44be90", 12, "user", "Riya Desai (guardian?)", "telegram.message.received", "ok", { channel: "telegram", detail: "DM: 'show me Kabir's marks'" }),
  ev("cor_44be90", 12, "agent", "classify_intent v6", "ai.classify", "ok", { latencyMs: 640, costUsd: 0.0006, detail: "intent: guardian.view_progress, student: Kabir Singh" }),
  ev("cor_44be90", 12, "system", "policy", "can(guardian, student.view, Kabir Singh)", "denied", { detail: "not a linked guardian of this student" }),
  ev("cor_44be90", 12, "agent", "Hallpass", "reply.refusal", "ok", { channel: "telegram", detail: "Told them they can only see their own linked children" }),
];

export const costDays: CostDay[] = Array.from({ length: 14 }, (_, i) => ({
  day: new Date(NOW - (13 - i) * DAY).toISOString().slice(0, 10),
  usd: +(0.18 + rand() * 0.5 + (i === 9 ? 0.9 : 0)).toFixed(2),
  runs: 180 + Math.floor(rand() * 260),
}));
export const dailyBudgetUsd = 1.5;

// Tracker: two buildings, three floors. Coordinates are a 1000 x 600 plan.
export const buildings: Building[] = [{ id: "b_main", name: "Main block" }, { id: "b_lab", name: "Lab block" }];
const r = (id: string, buildingId: string, name: string, floor: number, x: number, y: number, w: number, h: number, kind: Room["kind"] = "classroom"): Room =>
  ({ id, buildingId, name, floor, x, y, w, h, kind });
export const rooms: Room[] = [
  r("r_7a", "b_main", "7-A", 0, 20, 20, 160, 130), r("r_7b", "b_main", "7-B", 0, 190, 20, 160, 130),
  r("r_staff", "b_main", "Staff room", 0, 360, 20, 200, 130, "staff"), r("r_office", "b_main", "Office", 0, 20, 160, 160, 100, "office"),
  r("r_hall", "b_main", "Assembly hall", 0, 190, 160, 370, 160, "hall"),
  r("r_lab1", "b_lab", "Science lab 1", 0, 620, 20, 170, 140, "lab"), r("r_lab2", "b_lab", "Lab 2", 0, 800, 20, 170, 140, "lab"),
  r("r_ground", "b_lab", "Playground", 0, 620, 330, 350, 250, "ground"),
  r("r_8a", "b_main", "8-A", 1, 20, 20, 160, 130), r("r_8b", "b_main", "8-B", 1, 190, 20, 160, 130),
  r("r_lib", "b_main", "Library", 1, 360, 20, 200, 130, "other"), r("r_music", "b_main", "Music room", 1, 20, 160, 160, 110, "other"),
  r("r_comp", "b_lab", "Computer lab", 1, 620, 20, 350, 140, "lab"),
];

// Periods of the school day; P5 is after lunch.
export const PERIODS = [
  { n: 1, start: "08:00", end: "08:45" }, { n: 2, start: "08:45", end: "09:30" }, { n: 3, start: "09:40", end: "10:25" },
  { n: 4, start: "10:25", end: "11:10" }, { n: 5, start: "11:40", end: "12:25" }, { n: 6, start: "12:25", end: "13:10" },
  { n: 7, start: "13:20", end: "14:05" }, { n: 8, start: "14:05", end: "14:50" },
] as const;
const weekday = ((new Date(NOW).getDay() + 6) % 7) + 1; // 1 = Monday, today
const plan: [string, string, string, string, number[]][] = [
  ["t_rao", "c_7b", "r_lab1", "Science", [1, 3, 5, 7]], ["t_rao", "c_7a", "r_lab1", "Science", [2, 6]],
  ["t_iyer", "c_8a", "r_8a", "Maths", [1, 2, 6]], ["t_iyer", "c_7a", "r_7a", "Maths", [4, 5]],
  ["t_sheikh", "c_7b", "r_7b", "English", [2, 4]], ["t_sheikh", "c_7a", "r_7a", "English", [1, 6, 8]],
  ["t_menon", "c_8b", "r_8b", "Social", [1, 3, 4]], ["t_menon", "c_8a", "r_8a", "Social", [5, 8]],
  ["t_nair", "c_7b", "r_7b", "Hindi", [6, 8]], ["t_nair", "c_8b", "r_8b", "Hindi", [2, 5]],
  ["t_das", "c_8a", "r_comp", "Computer", [3, 4, 7]],
  ["t_reddy", "c_7b", "r_7b", "Maths", [1, 3, 5]], ["t_reddy", "c_8b", "r_8b", "Maths", [6, 7]],
  ["t_khan", "c_7a", "r_ground", "PE", [3, 7]], ["t_khan", "c_8b", "r_ground", "PE", [4, 8]],
];
export const timetable: TimetableSlot[] = plan.flatMap(([teacherId, classId, roomId, subject, ps]) =>
  ps.map((p) => ({ id: `tt_${teacherId}_${p}`, teacherId, classId, roomId, subject, weekday, start: PERIODS[p - 1]!.start, end: PERIODS[p - 1]!.end })));

export const checkins: Checkin[] = [
  { teacherId: "t_sheikh", roomId: "r_staff", status: "free", at: NOW - 4 * MIN, via: "telegram" },
  { teacherId: "t_khan", roomId: "r_ground", status: "on_duty", at: NOW - 22 * MIN, via: "location" },
  { teacherId: "t_menon", status: "off_campus", at: NOW - 70 * MIN, via: "web" },
  { teacherId: "t_iyer", status: "on_leave", at: today(7, 12), via: "telegram" },
];

// Vikram Iyer reported sick at 07:12; his slots need cover.
export const coverNeeds: CoverNeed[] = timetable.filter((s) => s.teacherId === "t_iyer").map((s) => ({ slotId: s.id, absentTeacherId: "t_iyer", suggestions: [] }));

export const demoAccounts = {
  admin: { userId: "u_meena", name: "Meena Joshi", role: "admin" as const },
  coordinator: { userId: "u_priya", name: "Priya Nair", role: "coordinator" as const, classIds: ["c_7a", "c_7b"] },
  teacher: { userId: "t_rao", name: "Anjali Rao", role: "teacher" as const },
  student: { userId: "s_0", name: "Aarav Sharma", role: "student" as const },
  guardian: { userId: "g_sharma", name: "Neha Sharma", role: "guardian" as const },
};
export const TIME = { MIN, HOUR, DAY };

export const deadItems: DeadItem[] = [
  { kind: "outbox", id: "ob_91a", status: "dead", attempts: 8, error: "403 Forbidden: bot was blocked by the user", correlationId: "cor_d1a930", at: new Date(NOW - 3 * HOUR).toISOString() },
  { kind: "outbox", id: "ob_77c", status: "dead", attempts: 8, error: "400 Bad Request: chat not found", correlationId: "cor_c90d12", at: new Date(NOW - 50 * MIN).toISOString() },
  { kind: "inbound", id: "in_3f2", status: "failed", attempts: 5, error: "fetch file: 502 Bad Gateway", correlationId: "cor_77e01b", at: new Date(NOW - 18 * MIN).toISOString() },
];

// Twenty school days of attendance for 7-B and the staff. Kabir has missed the last three days and Reyansh is
// under 75%, so both show as flagged; Vikram Iyer is on leave today, which drives the cover desk.
import { schoolDays } from "../lib/attendance";
const todayStr = new Date(NOW - new Date(NOW).getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
const days = schoolDays(todayStr, 20);
let aid = 0;
const att = (subjectKind: "student" | "teacher", subjectId: string, date: string, status: AttendanceRow["status"], classId?: string): AttendanceRow =>
  ({ id: `att_${aid++}`, subjectKind, subjectId, subjectName: (subjectKind === "student" ? students : teachers).find((x) => x.id === subjectId)?.name ?? "", classId: classId ?? null, date, status, note: null,
    markedBy: subjectKind === "student" ? "t_rao" : "u_meena", source: "web", at: `${date}T03:30:00.000Z`, supersedesId: null });
export const attendance: AttendanceRow[] = [
  ...students.flatMap((st) => days.slice(0, -1).map((d, i) => {
    const r = rand();
    const status: AttendanceRow["status"] =
      st.name.startsWith("Kabir") && i >= days.length - 4 ? "absent" :
      st.name.startsWith("Reyansh") && i % 3 !== 0 ? "absent" :
      r < 0.06 ? "absent" : r < 0.1 ? "late" : r < 0.12 ? "leave" : "present";
    return att("student", st.id, d, status, st.classId);
  })),
  ...teachers.flatMap((t) => days.map((d, i) => att("teacher", t.id, d, t.id === "t_iyer" && i === days.length - 1 ? "leave" : rand() < 0.04 ? "absent" : "present"))),
];

// Doubts in 7-B, one in each state, so the inbox, the student page and the assignment tab open mid-use.
const MINUTE = 60_000;
const iso = (t: number) => new Date(t).toISOString();
const dm = (id: string, doubtId: string, authorId: string, body: string, minsAgo: number, internal = false): StoredDoubtMessage =>
  ({ id, doubtId, authorId, authorRole: authorId.startsWith("t_") ? "teacher" : "student", body, fileKey: null, internal, at: iso(NOW - minsAgo * MINUTE) });
export const doubtMessages: StoredDoubtMessage[] = [
  dm("m_1", "d_1", "s_1", "How do I add 2/3 and 3/4? I don't get the common denominator part.", 35),
  dm("m_2", "d_2", "s_3", "Same as Q9, what do I multiply by?", 180),
  dm("m_3", "d_2", "t_reddy", "Three students are stuck here. Take it in class tomorrow.", 120, true),
  dm("m_4", "d_3", "s_0", "What should the conclusion say exactly?", 26 * 60),
  dm("m_5", "d_3", "t_rao", "Good question. I'll go over conclusions at the start of the next lesson.", 20 * 60),
  dm("m_6", "d_4", "s_9", "We don't have iodine at home. Can I use the class photo?", 30 * 60),
  dm("m_7", "d_4", "t_rao", "Yes, use the photo from class and say so in your method.", 28 * 60),
  dm("m_8", "d_5", "s_5", "Is chapter 4 in the test?", 3 * 24 * 60),
  dm("m_9", "d_5", "t_sheikh", "Yes, sections 4.1 to 4.3.", 2 * 24 * 60),
];
const doubt = (id: string, studentId: string, assignmentId: string | null, questionRef: string, state: Doubt["state"], createdMins: number, updatedMins: number, scheduledFor: string | null = null): Doubt => {
  const msgs = doubtMessages.filter((m) => m.doubtId === id && !m.internal);
  return { id, classId: "c_7b", studentId, studentName: students.find((x) => x.id === studentId)?.name ?? "", assignmentId, assignmentTitle: assignments.find((a) => a.id === assignmentId)?.title ?? null,
    questionRef, chapterRef: null, documentId: null, state, scheduledFor, scheduledLessonId: null, groupId: null,
    createdAt: iso(NOW - createdMins * MINUTE), updatedAt: iso(NOW - updatedMins * MINUTE), lastMessage: msgs.at(-1)?.body ?? null, messageCount: msgs.length };
};
export const doubts: Doubt[] = [
  doubt("d_1", "s_1", "a_frac", "Q9", "open", 35, 35),
  doubt("d_2", "s_3", "a_frac", "Q9", "acknowledged", 180, 120),
  doubt("d_3", "s_0", "a_photo", "Conclusion", "scheduled", 26 * 60, 20 * 60, new Date(NOW + 24 * 60 * MINUTE).toLocaleDateString("en-CA")),
  doubt("d_4", "s_9", "a_photo", "Iodine test", "answered", 30 * 60, 28 * 60),
  doubt("d_5", "s_5", null, "Chapter 4", "resolved", 3 * 24 * 60, 2 * 24 * 60),
];

// Insights for the two busiest 7-B assignments, built from the seeded doubts and work so every link resolves.
const wi = (assignmentId: string, state: WorkState) => workItems.filter((w) => w.assignmentId === assignmentId && w.state === state);
const fracBlocked = wi("a_frac", "blocked"), fracIdle = wi("a_frac", "assigned"), photoRedo = wi("a_photo", "revision_requested");
const studentNames = Object.fromEntries(students.map((x) => [x.id, x.name]));
const grp = (issue: string, basis: InsightGroup["basis"], ids: string[], evidenceIds: string[], questionRef?: string): InsightGroup =>
  ({ issue, basis, questionRef, students: [...new Set(ids)].map((id) => ({ id, name: studentNames[id] ?? id })), evidenceIds });
const insight = (assignmentId: string, minsAgo: number, payload: InsightPayload): AssignmentInsight =>
  ({ assignmentId, evidenceHash: `demo-${assignmentId}`, evidenceCount: new Set(payload.groups.flatMap((g) => g.evidenceIds)).size, payload,
    model: "demo", promptVersion: "demo", generatedAt: new Date(NOW - minsAgo * MINUTE).toISOString(), stale: false, students: studentNames });
export const insights: AssignmentInsight[] = [
  insight("a_frac", 40, {
    summary: "Most of the class is moving. The sticking point is Q9: finding a common denominator before adding. A short worked example in class would unblock this group.",
    groups: [
      grp("Common denominators", "confirmed", ["s_1", "s_3", ...fracBlocked.map((w) => w.studentId)], ["d_1", "d_2", ...fracBlocked.map((w) => w.id)], "Q9"),
      grp("Haven't started yet", "inferred", fracIdle.map((w) => w.studentId), fracIdle.map((w) => w.id)),
    ],
  }),
  insight("a_photo", 180, {
    summary: "Method sections are solid. Conclusions are the weak spot: several reports stop at the observation without saying what it shows. One student had no iodine at home.",
    groups: [
      grp("Conclusion doesn't explain the result", "confirmed", ["s_0", ...photoRedo.map((w) => w.studentId)], ["d_3", ...photoRedo.map((w) => w.id)], "Conclusion"),
      grp("No iodine at home", "confirmed", ["s_9"], ["d_4"], "Iodine test"),
    ],
  }),
];

// Today's lessons for each slot, plus last week's notes so My learning has something to show.
const lesson = (l: Partial<Lesson> & Pick<Lesson, "id" | "classId" | "slotId" | "date" | "teacherId" | "start" | "end">): Lesson =>
  ({ subject: null, status: "planned", topic: null, notesDocumentId: null, answeredAt: null, scheduledDoubtIds: [], ...l });
export const lessons: Lesson[] = [
  ...timetable.map((t) => lesson({ id: `ls_${t.id}`, classId: t.classId ?? "", slotId: t.id, teacherId: t.teacherId, date: todayStr, start: t.start, end: t.end, subject: t.subject ?? null,
    // The conclusions doubt was scheduled for Anjali Rao's next 7-B Science lesson.
    scheduledDoubtIds: t.teacherId === "t_rao" && t.classId === "c_7b" && t.start === "08:00" ? ["d_3"] : [] })),
  lesson({ id: "ls_past1", classId: "c_7b", slotId: "tt_t_rao_1", teacherId: "t_rao", date: days.at(-2)!, start: "08:00", end: "08:45", subject: "Science", status: "completed", topic: "Photosynthesis: the starch test", notesDocumentId: "doc_n1", answeredAt: new Date(NOW - 24 * 60 * MINUTE).toISOString() }),
  lesson({ id: "ls_past2", classId: "c_7b", slotId: "tt_t_reddy_3", teacherId: "t_reddy", date: days.at(-3)!, start: "09:40", end: "10:25", subject: "Maths", status: "partial", topic: "Adding unlike fractions (continues next lesson)", notesDocumentId: "doc_n2", answeredAt: new Date(NOW - 2 * 24 * 60 * MINUTE).toISOString() }),
];
export const classNotes: ClassNote[] = [
  { lessonId: "ls_past1", date: days.at(-2)!, subject: "Science", topic: "Photosynthesis: the starch test", documentId: "doc_n1", fileKey: "demo/starch-test-notes.pdf", mime: "application/pdf" },
  { lessonId: "ls_past2", date: days.at(-3)!, subject: "Maths", topic: "Adding unlike fractions (continues next lesson)", documentId: "doc_n2", fileKey: "demo/fractions-board.jpg", mime: "image/jpeg" },
];
