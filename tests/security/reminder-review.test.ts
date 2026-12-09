// #72: staff can see whom Hallpass would remind and why, approve family messages, preview and run. A reminder is
// rechecked just before it goes out, and a run can be repeated without a second send.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assignmentReminders, decideReminder, reminderSweep, staffRun } from "../../apps/app/worker/jobs/reminders";
import { deliver } from "../../apps/app/worker/channels/outbox";
import { fakeTelegram, makeEnv, queueMsg, seed } from "./harness";

const H = 3_600_000;
const NOON = Date.UTC(2026, 11, 8, 4, 30); // 10:00 IST
const NIGHT = Date.UTC(2026, 11, 8, 16, 30); // 22:00 IST, quiet hours until 07:00
const teacherA = { userId: "tchA", schoolId: "schA", role: "teacher" as const, classIds: ["clsA"] };
const adminA = { userId: "admA", schoolId: "schA", role: "admin" as const };
let h: ReturnType<typeof makeEnv>;

// Three students in one class, same overdue assignment: silent, stuck, handed in.
beforeEach(() => {
  h = makeEnv(); seed(h.sql); fakeTelegram();
  h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES ('asg', 'schA', 'clsA', 'tchA', 'Essay', 'x', ?, 'published', 0)`, NOON - 50 * H);
  for (const [n, tg] of [["2", 511], ["3", 512]] as const) {
    h.sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES (?, 'schA', 'student', ?, 'en', 0)`, `usr${n}`, `Kid ${n}`);
    h.sql(`INSERT INTO students (id, school_id, class_id, user_id, name, roster_key) VALUES (?, 'schA', 'clsA', ?, ?, ?)`, `stu${n}`, `usr${n}`, `Kid ${n}`, `kid-${n}`);
    h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', ?, ?, 'schA', 0)`, String(tg), `usr${n}`);
  }
  h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('w1', 'schA', 'asg', 'stuA', 'assigned')`);
  h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state, last_activity_at) VALUES ('w2', 'schA', 'asg', 'stu2', 'blocked', ?)`, NOON - 30 * H);
  h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('w3', 'schA', 'asg', 'stu3', 'submitted')`);
  // Riya A's and Kid 2's families have opted in on Telegram
  for (const [g, stu, tg] of [["gA", "stuA", "777"], ["g2", "stu2", "778"]]) {
    h.sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES (?, 'schA', 'guardian', 'Parent', 'en', 0)`, g);
    h.sql(`INSERT INTO student_guardians (school_id, student_id, guardian_id, opted_in_at) VALUES ('schA', ?, ?, 1)`, stu, g);
    h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', ?, ?, 'schA', 0)`, tg, g);
  }
});
afterEach(() => vi.unstubAllGlobals());

const decisions = () => h.sql(`SELECT work_item_id AS w, rule, decision FROM reminder_decisions ORDER BY work_item_id, rule`);
const bucket = async (now = NOON) => Object.fromEntries((await assignmentReminders(h.env, teacherA, "asg", "c", now)).rows.map((r) => [r.workItemId, r.bucket]));

describe("silent, stuck and handed in", () => {
  it("get distinct outcomes; family messages wait for approval, nothing reaches a family on its own", async () => {
    await reminderSweep(h.env, NOON, "schA");
    expect(decisions()).toEqual([
      { w: "w1", rule: "overdue", decision: "send" },
      { w: "w1", rule: "overdue_guardian", decision: "pending_approval" },
      { w: "w1", rule: "overdue_teacher", decision: "send" },
      { w: "w2", rule: "blocked_guardian", decision: "pending_approval" },
      { w: "w3", rule: "done", decision: "skip_state" },
    ]);
    expect(h.sql(`SELECT chat_id FROM outbox ORDER BY chat_id`).map((r) => r.chat_id)).toEqual(["501", "502"]); // student and teacher digest
    expect(await bucket()).toEqual({ w1: "approval", w2: "approval", w3: "submitted" });
  });

  it("the Reminders rows explain quiet hours and what comes next, with no recipient ids", async () => {
    h.sql(`UPDATE work_items SET state = 'in_progress' WHERE id = 'w1'`);
    h.sql(`UPDATE assignments SET due_at = ? WHERE id = 'asg'`, NIGHT + 10 * H);
    await reminderSweep(h.env, NIGHT, "schA"); // second nudge for w1, held for the morning
    const { rows } = await assignmentReminders(h.env, teacherA, "asg", "c", NIGHT);
    const w1 = rows.find((r) => r.workItemId === "w1")!;
    expect(w1).toMatchObject({ bucket: "quiet", nextAt: new Date(Date.UTC(2026, 11, 9, 1, 30)).toISOString() });
    expect(w1.reason).toMatch(/quiet hours until/);
    expect(rows.find((r) => r.workItemId === "w2")).toMatchObject({ bucket: "approval" }); // stuck a day: family message waits
    h.sql(`UPDATE reminder_decisions SET decision = 'skip_staff' WHERE work_item_id = 'w2'`);
    expect((await assignmentReminders(h.env, teacherA, "asg", "c", NIGHT)).rows.find((r) => r.workItemId === "w2")).toMatchObject({ bucket: "help" });
    // Without the random ids (a UUID can contain "501"): no chat id appears in any field.
    expect(JSON.stringify(rows.map(({ decisionId: _d, doubtId: _b, workItemId: _w, ...r }) => r))).not.toMatch(/50[12]|777|778/);
  });

  it("a reminder queued overnight is not sent if the student hands in before morning", async () => {
    h.sql(`UPDATE work_items SET state = 'in_progress' WHERE id = 'w1'`);
    h.sql(`UPDATE assignments SET due_at = ? WHERE id = 'asg'`, NIGHT + 10 * H);
    await reminderSweep(h.env, NIGHT, "schA");
    const { id } = h.sql(`SELECT id FROM outbox WHERE chat_id = '501'`)[0];
    h.sql(`UPDATE work_items SET state = 'submitted' WHERE id = 'w1'`);
    h.sql(`UPDATE outbox SET not_before = NULL WHERE id = ?`, id); // morning
    const api = fakeTelegram();
    const m = queueMsg({ outboxId: id });
    await deliver(h.env, m as any);
    expect(api.sends()).toHaveLength(0);
    expect(m.acked).toBe(true);
    expect(h.sql(`SELECT status, error FROM outbox WHERE id = ?`, id)[0]).toEqual({ status: "cancelled", error: "suppressed: work_submitted" });
    expect(h.sql(`SELECT decision FROM reminder_decisions WHERE outbox_id = ?`, id)[0].decision).toBe("suppressed");
  });
});

describe("a family that paused messages", () => {
  it("gets no message about that child, even one already queued, and still another child's", async () => {
    h.sql(`UPDATE student_guardians SET messages_paused_at = 1 WHERE student_id = 'stu2'`);
    await reminderSweep(h.env, NOON, "schA");
    expect(decisions().find((d) => d.w === "w2" && d.rule === "blocked_guardian")?.decision).toBe("skip_optout");
    expect(decisions().find((d) => d.w === "w1" && d.rule === "overdue_guardian")?.decision).toBe("pending_approval"); // Riya A's family is not paused
    // paused after the approval queued it: held back just before sending
    h.sql(`UPDATE student_guardians SET messages_paused_at = NULL WHERE student_id = 'stu2'`);
    const id = h.sql(`SELECT id FROM reminder_decisions WHERE work_item_id = 'w1' AND decision = 'pending_approval'`)[0].id;
    await decideReminder(h.env, teacherA, id, "approve", "c", NOON);
    h.sql(`UPDATE student_guardians SET messages_paused_at = 1 WHERE student_id = 'stuA'`);
    const { id: out } = h.sql(`SELECT id FROM outbox WHERE chat_id = '777'`)[0];
    await deliver(h.env, queueMsg({ outboxId: out }) as any);
    expect(h.sql(`SELECT status FROM outbox WHERE id = ?`, out)[0].status).toBe("cancelled");
  });
});

describe("a reminder's story in Activity", () => {
  it("decisions, the approval, the messages and a suppression all carry the assignment's reference", async () => {
    h.sql(`INSERT INTO audit_events (id, school_id, correlation_id, actor_kind, action, resource_kind, resource_id, outcome, created_at) VALUES ('e0', 'schA', 'story-1', 'user', 'assignment.create', 'assignment', 'asg', 'ok', 0)`);
    await reminderSweep(h.env, NOON, "schA");
    const decided = h.sql(`SELECT correlation_id AS cid, outcome, detail FROM audit_events WHERE action = 'reminder.decided'`);
    expect(decided.length).toBeGreaterThan(0);
    expect(new Set(decided.map((r) => r.cid))).toEqual(new Set(["story-1"]));
    expect(JSON.stringify(decided)).not.toMatch(/Kid|Parent|"(50[12]|51[12]|77[78])"/); // no names or chat ids
    const id = h.sql(`SELECT id FROM reminder_decisions WHERE work_item_id = 'w1' AND decision = 'pending_approval'`)[0].id;
    await decideReminder(h.env, teacherA, id, "approve", "request-9", NOON);
    expect(h.sql(`SELECT correlation_id AS cid FROM audit_events WHERE action = 'reminder.approve'`)[0].cid).toBe("story-1");
    expect(new Set(h.sql(`SELECT correlation_id AS cid FROM outbox`).map((r) => r.cid))).toEqual(new Set(["story-1"]));
    const { id: out } = h.sql(`SELECT id FROM outbox WHERE chat_id = '777'`)[0];
    h.sql(`UPDATE work_items SET state = 'submitted' WHERE id = 'w1'`);
    await deliver(h.env, queueMsg({ outboxId: out }) as any);
    expect(h.sql(`SELECT correlation_id AS cid, outcome FROM audit_events WHERE action = 'reminder.suppressed'`)).toEqual([{ cid: "story-1", outcome: "skipped" }]);
  });
  it("an assignment with no creation row still gets one stable reference", async () => {
    await reminderSweep(h.env, NOON, "schA");
    expect(new Set(h.sql(`SELECT correlation_id AS cid FROM audit_events WHERE action = 'reminder.decided'`).map((r) => r.cid))).toEqual(new Set(["assignment:asg"]));
  });
});

describe("approval", () => {
  beforeEach(async () => { await reminderSweep(h.env, NOON, "schA"); });
  const pending = (w: string) => h.sql(`SELECT id FROM reminder_decisions WHERE work_item_id = ? AND decision = 'pending_approval'`, w)[0].id as string;

  it("approve sends once, even on a double tap; skip sends nothing", async () => {
    const id = pending("w1");
    expect(await decideReminder(h.env, teacherA, id, "approve", "c", NOON)).toEqual({ decision: "send" });
    expect(await decideReminder(h.env, teacherA, id, "approve", "c", NOON)).toEqual({ decision: "send" });
    expect(h.sql(`SELECT count(*) AS n FROM outbox WHERE chat_id = '777'`)[0].n).toBe(1);
    expect(await decideReminder(h.env, teacherA, pending("w2"), "skip", "c", NOON)).toEqual({ decision: "skip_staff" });
    expect(h.sql(`SELECT count(*) AS n FROM outbox WHERE chat_id = '778'`)[0].n).toBe(0);
    expect(h.sql(`SELECT action, outcome FROM audit_events WHERE action IN ('reminder.approve', 'reminder.skip') ORDER BY action`)).toEqual([
      { action: "reminder.approve", outcome: "ok" }, { action: "reminder.skip", outcome: "skipped" },
    ]);
  });

  it("an approval after the student handed in, or after the family withdrew, is suppressed, not sent", async () => {
    const id1 = pending("w1"), id2 = pending("w2");
    h.sql(`UPDATE work_items SET state = 'submitted' WHERE id = 'w1'`);
    h.sql(`UPDATE student_guardians SET opted_in_at = NULL WHERE guardian_id = 'g2'`);
    expect(await decideReminder(h.env, teacherA, id1, "approve", "c", NOON)).toEqual({ decision: "suppressed" });
    expect(await decideReminder(h.env, teacherA, id2, "approve", "c", NOON)).toEqual({ decision: "suppressed" });
    expect(h.sql(`SELECT count(*) AS n FROM outbox WHERE chat_id IN ('777', '778')`)[0].n).toBe(0);
  });

  it("only staff of the class can decide; another school sees nothing", async () => {
    const id = pending("w1");
    await expect(decideReminder(h.env, { ...teacherA, classIds: ["clsX"] }, id, "approve", "c", NOON)).rejects.toThrow(/not_your_class/);
    await expect(decideReminder(h.env, { userId: "usrA", schoolId: "schA", role: "student", studentId: "stuA" }, id, "approve", "c", NOON)).rejects.toThrow();
    await expect(decideReminder(h.env, { userId: "tchB", schoolId: "schB", role: "teacher", classIds: ["clsB"] }, id, "approve", "c", NOON)).rejects.toThrow(/not_found|reminder/);
    await expect(assignmentReminders(h.env, { userId: "tchB", schoolId: "schB", role: "teacher", classIds: ["clsB"] }, "asg", "c", NOON)).rejects.toThrow();
    expect(h.sql(`SELECT decision FROM reminder_decisions WHERE id = ?`, id)[0].decision).toBe("pending_approval");
  });
});

describe("preview and run", () => {
  it("a preview counts by outcome and destination and writes and sends nothing", async () => {
    const r = await staffRun(h.env, teacherA, true, "c", NOON);
    expect(r.byOutcome).toEqual({ queued: { student: 1, teacher: 1 }, held_quiet: {}, waiting_approval: { guardian: 2 }, no_destination: {} });
    expect(h.sql(`SELECT count(*) AS n FROM reminder_decisions`)[0].n).toBe(0);
    expect(h.sql(`SELECT count(*) AS n FROM outbox`)[0].n).toBe(0);
    expect(h.outbox).toHaveLength(0);
  });

  it("run now, run again, and the scheduler too: at most one send per recipient, decisions stay visible", async () => {
    await staffRun(h.env, teacherA, false, "c", NOON);
    await staffRun(h.env, teacherA, false, "c", NOON + 60_000);
    await reminderSweep(h.env, NOON + 15 * 60_000);
    expect(h.sql(`SELECT chat_id, count(*) AS n FROM outbox GROUP BY chat_id ORDER BY chat_id`)).toEqual([{ chat_id: "501", n: 1 }, { chat_id: "502", n: 1 }]);
    expect(decisions()).toHaveLength(5);
  });

  it("a teacher's run covers only their classes; a coordinator may preview but not send", async () => {
    const r = await staffRun(h.env, { ...teacherA, classIds: ["clsZ"] }, false, "c", NOON);
    expect(r.decisions).toBe(0);
    await expect(staffRun(h.env, { userId: "c1", schoolId: "schA", role: "coordinator", classIds: ["clsA"] }, false, "c", NOON)).rejects.toThrow(/role_lacks_action/);
    expect((await staffRun(h.env, adminA, true, "c", NOON)).decisions).toBe(5);
  });
});
