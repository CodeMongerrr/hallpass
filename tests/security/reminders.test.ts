// Reminder ladder: state-aware, quiet hours, guardian only if opted in, one decision row per rule, never two sends.
import { beforeEach, describe, expect, it } from "vitest";
import { decide, decideReminder, quietUntil, reminderSweep, DEFAULT_LADDER } from "../../apps/app/worker/jobs/reminders";
import { briefings as morningBriefing } from "../../apps/app/worker/jobs/briefing";
import { makeEnv, seed } from "./harness";

const H = 3_600_000;
// 2026-12-08 10:00 IST = 04:30 UTC, outside quiet hours
const NOON = Date.UTC(2026, 11, 8, 4, 30);

describe("decide", () => {
  const rules = (state: Parameters<typeof decide>[0], hoursLeft: number, idleH = 0) =>
    decide(state, NOON + hoursLeft * H, NOON - idleH * H, NOON).map((d) => `${d.rule}:${d.decision}${d.audience ? `:${d.audience}` : ""}`);

  it.each([
    ["assigned", 60, 0, []],
    ["assigned", 40, 0, ["first_nudge:send:student"]],
    ["assigned", 10, 0, ["second_nudge:send:student"]],
    ["assigned", -1, 0, ["overdue:send:student", "overdue_teacher:send:teacher"]],
    ["assigned", -50, 0, ["overdue:send:student", "overdue_teacher:send:teacher", "overdue_guardian:escalate:guardian"]],
    ["in_progress", 40, 0, ["first_nudge:skip_state"]],
    ["in_progress", 10, 0, ["second_nudge:send:student"]],
    ["in_progress", -50, 0, ["overdue:skip_state"]],
    ["blocked", 10, 2, ["blocked:skip_state"]],
    ["blocked", 10, 30, ["blocked_guardian:escalate:guardian"]],
    ["submitted", -5, 0, ["done:skip_state"]],
    ["completed", 10, 0, ["done:skip_state"]],
    ["revision_requested", 10, 0, ["second_nudge:send:student"]],
    ["revision_requested", -1, 0, ["overdue:skip_state", "overdue_teacher:send:teacher"]],
  ] as const)("%s, %sh left, idle %sh", (state, left, idle, want) => {
    expect(rules(state, left, idle)).toEqual(want);
  });

  it("every step is a policy field", () => {
    expect(decide("assigned", NOON + 60 * H, null, NOON, { ...DEFAULT_LADDER, firstNudgeH: 72 }).map((d) => d.rule)).toEqual(["first_nudge"]);
  });
});

describe("quiet hours", () => {
  it("21:00-07:00 IST holds a 22:00 message until 07:00", () => {
    const t = Date.UTC(2026, 11, 8, 16, 30); // 22:00 IST
    expect(quietUntil(t, "Asia/Kolkata", "21:00", "07:00")).toBe(Date.UTC(2026, 11, 9, 1, 30));
  });
  it("lets a 10:00 message through, and handles a window that does not wrap midnight", () => {
    expect(quietUntil(NOON, "Asia/Kolkata", "21:00", "07:00")).toBeNull();
    expect(quietUntil(NOON, "Asia/Kolkata", "09:00", "11:00")).toBe(Date.UTC(2026, 11, 8, 5, 30));
  });
});


// A period today (Tue 8 Dec) for tchA: a teacher with nothing today and nothing pending gets no briefing (#86).
const period = (sql: (q: string, ...p: unknown[]) => unknown) => {
  sql(`INSERT INTO buildings (id, school_id, name) VALUES ('bA', 'schA', 'Main')`);
  sql(`INSERT INTO rooms (id, school_id, building_id, name, x, y, w, h) VALUES ('rA', 'schA', 'bA', '101', 0, 0, 1, 1)`);
  sql(`INSERT INTO timetable_slots (id, school_id, teacher_id, class_id, room_id, subject, weekday, start, "end") VALUES ('tsA', 'schA', 'tchA', 'clsA', 'rA', 'Maths', 2, '09:00', '09:45')`);
};

describe("sweep", () => {
  let h: ReturnType<typeof makeEnv>;
  beforeEach(() => {
    h = makeEnv(); seed(h.sql);
    h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES ('asg', 'schA', 'clsA', 'tchA', 'Essay', 'x', ?, 'published', 0)`, NOON - 50 * H);
    h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('wi', 'schA', 'asg', 'stuA', 'assigned')`);
    // the same assignment id pattern in school B must never be touched by a school A run
    h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES ('asgB', 'schB', 'clsB', 'tchB', 'Essay', 'x', ?, 'published', 0)`, NOON - 50 * H);
    h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('wiB', 'schB', 'asgB', 'stuB', 'assigned')`);
  });

  it("logs every decision, skips included; a guardian who has not opted in is never messaged", async () => {
    h.sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES ('gA', 'schA', 'guardian', 'Parent', 'en', 0)`);
    h.sql(`INSERT INTO student_guardians (school_id, student_id, guardian_id) VALUES ('schA', 'stuA', 'gA')`); // not opted in
    h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', '777', 'gA', 'schA', 0)`);
    await reminderSweep(h.env, NOON, "schA");
    expect(h.sql(`SELECT rule, decision FROM reminder_decisions ORDER BY rule`)).toEqual([
      { rule: "overdue", decision: "send" }, { rule: "overdue_guardian", decision: "skip_optout" }, { rule: "overdue_teacher", decision: "send" },
    ]);
    expect(h.sql(`SELECT chat_id FROM outbox ORDER BY chat_id`).map((r) => r.chat_id)).toEqual(["501", "502"]); // student, teacher digest
    expect(h.sql(`SELECT count(*) AS n FROM outbox WHERE chat_id = '777'`)[0].n).toBe(0);
  });

  it("opted-in guardian gets the escalation only once a teacher approves it, with no grades and no other children", async () => {
    h.sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES ('gA', 'schA', 'guardian', 'Parent', 'en', 0)`);
    h.sql(`INSERT INTO student_guardians (school_id, student_id, guardian_id, opted_in_at) VALUES ('schA', 'stuA', 'gA', 1)`);
    h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', '777', 'gA', 'schA', 0)`);
    await reminderSweep(h.env, NOON, "schA");
    expect(h.sql(`SELECT count(*) AS n FROM outbox WHERE chat_id = '777'`)[0].n).toBe(0);
    const { id } = h.sql(`SELECT id FROM reminder_decisions WHERE rule = 'overdue_guardian' AND decision = 'pending_approval'`)[0];
    await decideReminder(h.env, { userId: "tchA", schoolId: "schA", role: "teacher", classIds: ["clsA"] }, id, "approve", "c", NOON);
    const text = JSON.parse(h.sql(`SELECT payload FROM outbox WHERE chat_id = '777'`)[0].payload).text as string;
    expect(text).toContain("Riya");
    expect(text).not.toMatch(/Riya B|grade|marks/i);
  });

  it("running twice (cron + demo button) sends nothing new", async () => {
    await reminderSweep(h.env, NOON, "schA");
    const n = h.sql(`SELECT count(*) AS n FROM outbox`)[0].n;
    const q = h.outbox.length;
    await reminderSweep(h.env, NOON + 60_000, "schA");
    expect(h.sql(`SELECT count(*) AS n FROM outbox`)[0].n).toBe(n);
    expect(h.outbox.length).toBe(q);
  });

  it("a school-scoped run leaves other schools alone", async () => {
    await reminderSweep(h.env, NOON, "schA");
    expect(h.sql(`SELECT DISTINCT school_id FROM reminder_decisions`)).toEqual([{ school_id: "schA" }]);
    expect(h.sql(`SELECT DISTINCT school_id FROM outbox`)).toEqual([{ school_id: "schA" }]);
  });

  it("at 22:00 the reminder is queued for 07:00, not sent and not dropped", async () => {
    const night = Date.UTC(2026, 11, 8, 16, 30);
    await reminderSweep(h.env, night, "schA");
    expect(h.sql(`SELECT DISTINCT not_before FROM outbox`)).toEqual([{ not_before: Date.UTC(2026, 11, 9, 1, 30) }]);
  });

  it("a new due date re-arms the ladder", async () => {
    await reminderSweep(h.env, NOON, "schA");
    h.sql(`UPDATE assignments SET due_at = ? WHERE id = 'asg'`, NOON + 10 * H);
    await reminderSweep(h.env, NOON, "schA");
    expect(h.sql(`SELECT rule FROM reminder_decisions WHERE rule = 'second_nudge'`)).toHaveLength(1);
  });

  it("morning briefing goes once per teacher per day", async () => {
    period(h.sql);
    await morningBriefing(h.env, NOON, true, "schA");
    await morningBriefing(h.env, NOON, true, "schA");
    expect(h.sql(`SELECT chat_id FROM outbox`)).toEqual([{ chat_id: "502" }]);
  });
});

describe("missed cron ticks", () => {
  let h2: ReturnType<typeof makeEnv>;
  beforeEach(() => { h2 = makeEnv(); seed(h2.sql); });
  const IST = (hh: number, mm: number) => Date.UTC(2026, 11, 8, hh - 5, mm - 30);

  it("the 07:30 tick was skipped: 07:45 still sends the briefing, once", async () => {
    period(h2.sql);
    expect((await morningBriefing(h2.env, IST(7, 29), false, "schA")).sent).toBe(0);
    expect((await morningBriefing(h2.env, IST(7, 45), false, "schA")).sent).toBe(1);
    expect((await morningBriefing(h2.env, IST(7, 58), false, "schA")).sent).toBe(0);
    expect((await morningBriefing(h2.env, IST(8, 0), false, "schA")).sent).toBe(0);
    expect(h2.sql(`SELECT count(*) AS n FROM outbox`)[0].n).toBe(1);
  });

  it("stale check-ins are found across a skipped tick", async () => {
    const { expireCheckins } = await import("../../apps/app/worker/jobs/reminders");
    const t0 = IST(10, 0); // a school-day time: check-ins outside duty hours are never announced
    await expireCheckins(h2.env, t0);
    h2.sql(`INSERT INTO teacher_checkins (id, school_id, teacher_id, room_id, status, source, at, expires_at) VALUES ('k1', 'schA', 'tchA', NULL, 'in_room', 'web', ?, ?)`, t0, t0 + 20 * 60_000);
    // next run comes 30 minutes later (one tick missed); the check-in expired 10 minutes before it
    expect(await expireCheckins(h2.env, t0 + 30 * 60_000)).toEqual({ expired: 1 });
    expect(await expireCheckins(h2.env, t0 + 45 * 60_000)).toEqual({ expired: 0 }); // not reported twice
    expect(h2.broadcasts).toHaveLength(1);
  });

  it("the check-in look-back is capped at one day, and the last-run time never moves back", async () => {
    const { expireCheckins } = await import("../../apps/app/worker/jobs/reminders");
    const t0 = IST(10, 0); // a school-day time: check-ins outside duty hours are never announced
    h2.sql(`INSERT INTO job_runs (name, last_run_at) VALUES ('expire_checkins', ?)`, t0 - 10 * 24 * 3_600_000);
    h2.sql(`INSERT INTO teacher_checkins (id, school_id, teacher_id, room_id, status, source, at, expires_at) VALUES ('old', 'schA', 'tchA', NULL, 'in_room', 'web', 0, ?)`, t0 - 5 * 24 * 3_600_000);
    expect(await expireCheckins(h2.env, t0)).toEqual({ expired: 0 }); // five days old: outside the one-day cap
    await expireCheckins(h2.env, t0 - 60_000); // an older run finishing late
    expect(h2.sql(`SELECT last_run_at AS t FROM job_runs`)[0].t).toBe(t0);
  });

  it("a forced briefing from /ops/run after the morning's one sends nothing new", async () => {
    period(h2.sql);
    await morningBriefing(h2.env, IST(7, 30), false, "schA");
    expect((await morningBriefing(h2.env, IST(10, 0), true, "schA")).sent).toBe(0);
    expect(h2.sql(`SELECT count(*) AS n FROM outbox`)[0].n).toBe(1);
  });

  it("malformed duty hours fall back to 07:30-15:30, the same rule as the API", async () => {
    const { expireCheckins } = await import("../../apps/app/worker/jobs/reminders");
    h2.sql(`INSERT INTO policies (id, school_id, version, ladder, channels, approvals, created_at) VALUES ('p9', 'schA', 9, '{}', '{}', '{}', 0)`);
    try { h2.sql(`ALTER TABLE policies ADD COLUMN duty_start text`); h2.sql(`ALTER TABLE policies ADD COLUMN duty_end text`); } catch { /* already there */ }
    h2.sql(`UPDATE policies SET duty_start = '07:30', duty_end = '25:00' WHERE id = 'p9'`); // would mean "until midnight"
    const evening = IST(20, 0);
    h2.sql(`INSERT INTO teacher_checkins (id, school_id, teacher_id, room_id, status, source, at, expires_at) VALUES ('ev', 'schA', 'tchA', NULL, 'in_room', 'web', ?, ?)`, evening, evening + 60_000);
    expect(await expireCheckins(h2.env, evening + 120_000)).toEqual({ expired: 0 });
  });

  it("a check-in made off duty is never announced as stale", async () => {
    const { expireCheckins } = await import("../../apps/app/worker/jobs/reminders");
    const evening = IST(17, 0), dayTime = IST(10, 0);
    h2.sql(`INSERT INTO teacher_checkins (id, school_id, teacher_id, room_id, status, source, at, expires_at) VALUES ('off', 'schA', 'tchA', NULL, 'in_room', 'web', ?, ?)`, evening, evening + 90 * 60_000);
    h2.sql(`INSERT INTO teacher_checkins (id, school_id, teacher_id, room_id, status, source, at, expires_at) VALUES ('on', 'schA', 'tchA', NULL, 'in_room', 'web', ?, ?)`, dayTime, dayTime + 90 * 60_000);
    expect(await expireCheckins(h2.env, dayTime + 100 * 60_000)).toEqual({ expired: 1 });
    expect(await expireCheckins(h2.env, evening + 100 * 60_000)).toEqual({ expired: 0 });
    expect(h2.broadcasts).toHaveLength(1);
  });
});
