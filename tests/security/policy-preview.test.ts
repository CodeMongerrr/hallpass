// #71: a policy preview and a reminder run over the same learners decide the same thing, under any published policy.
import { beforeEach, describe, expect, it } from "vitest";
import { policyFor, previewDelivery, previewItem, reminderSweep } from "../../apps/app/worker/jobs/reminders";
import { fakeTelegram, makeEnv, seed } from "./harness";

const H = 3_600_000;
const NOON = Date.UTC(2026, 11, 8, 4, 30); // 10:00 IST
let h: ReturnType<typeof makeEnv>;

// The #72 set-up: one overdue assignment; a silent learner, a stuck one, one who handed in. Two families opted in.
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
  for (const [g, stu, tg] of [["gA", "stuA", "777"], ["g2", "stu2", "778"]]) {
    h.sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES (?, 'schA', 'guardian', 'Parent', 'en', 0)`, g);
    h.sql(`INSERT INTO student_guardians (school_id, student_id, guardian_id, opted_in_at) VALUES ('schA', ?, ?, 1)`, stu, g);
    h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', ?, ?, 'schA', 0)`, tg, g);
  }
});

const items = () => h.sql(`SELECT w.id, w.state, w.last_activity_at AS lastActivityAt, a.due_at AS dueAt FROM work_items w JOIN assignments a ON a.id = w.assignment_id ORDER BY w.id`) as { id: string; state: never; lastActivityAt: number | null; dueAt: number }[];
const ran = () => h.sql(`SELECT work_item_id AS w, rule, decision FROM reminder_decisions ORDER BY work_item_id, rule`);
async function previewed() {
  const pol = await policyFor(h.env, "schA");
  return items().flatMap((it) => previewItem(pol, "Asia/Kolkata", NOON, it).map((s) => ({ w: it.id, rule: s.rule, decision: s.decision })))
    .sort((a, b) => a.w.localeCompare(b.w) || a.rule.localeCompare(b.rule));
}

describe("policy preview against a reminder run", () => {
  it("matches the run's decisions under the default policy", async () => {
    const preview = await previewed();
    await reminderSweep(h.env, NOON, "schA");
    expect(preview).toEqual(ran());
  });

  it("still matches after a policy that lets family messages go without approval", async () => {
    h.sql(`INSERT INTO policies (id, school_id, version, quiet_start, quiet_end, ladder, channels, approvals, created_at) VALUES ('p2', 'schA', 2, '21:00', '07:00', ?, '["telegram"]', '[]', 0)`,
      JSON.stringify({ firstNudgeH: 48, secondNudgeH: 24, guardianOverdueH: 48, guardianBlockedH: 24, guardian: true, guardianApproval: false }));
    const preview = await previewed();
    expect(preview.find((x) => x.rule === "blocked_guardian")?.decision).toBe("escalate");
    await reminderSweep(h.env, NOON, "schA");
    expect(preview).toEqual(ran());
  });

  it("shows the four made-up learners in school time without sending", async () => {
    const pol = await policyFor(h.env, "schA");
    const r = previewDelivery(pol, "Asia/Kolkata", NOON);
    const by = Object.fromEntries(r.cases.map((c) => [c.key, c.steps.map((s) => `${s.rule}:${s.outcome}`)]));
    expect(by).toEqual({
      quiet_hours: ["second_nudge:held_quiet"],
      blocked: ["blocked_guardian:waiting_approval"],
      submitted: ["done:not_sent"],
      guardian_opted_out: ["overdue:queued", "overdue_teacher:queued", "overdue_guardian:no_destination"],
    });
    expect(r.cases[0]!.steps[0]!.sendsAt).toMatch(/7:00/); // held until quiet hours end, in IST
    expect(h.sql(`SELECT count(*) AS n FROM outbox`)[0].n).toBe(0);
    const off = previewDelivery({ ...pol, telegramReminders: false }, "Asia/Kolkata", NOON);
    expect(off.cases.flatMap((c) => c.steps.map((s) => s.outcome)).every((o) => o === "reminders_off")).toBe(true);
  });
});
