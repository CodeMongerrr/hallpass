// #86 Today at school: role-scoped briefings that lead with what changed and link to the task; once per day, on the
// person's own account, never late after an outage, never when off or when nothing needs them; scope is read at
// send time, so a teacher moved off a class stops hearing about it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { briefings, composeBriefing, setBriefing } from "../../apps/app/worker/jobs/briefing";
import { telegramWebhook } from "../../apps/app/worker/channels/gateway";
import { processInbound } from "../../apps/app/worker/channels/inbound";
import { fakeTelegram, makeEnv, msgUpdate, post, seed } from "./harness";

const IST = (hh: number, mm: number) => Date.UTC(2026, 11, 8, hh - 5, mm - 30); // Tue 8 Dec 2026, school time
const H = 3_600_000;
const teacher = { userId: "tchA", schoolId: "schA", role: "teacher" as const, classIds: ["clsA"] };
let h: ReturnType<typeof makeEnv>;

beforeEach(() => {
  h = makeEnv(); seed(h.sql); fakeTelegram();
  (h.env as any).APP_URL = "https://app.example";
  h.sql(`INSERT INTO buildings (id, school_id, name) VALUES ('b', 'schA', 'Main')`);
  for (const r of ["101", "102", "Lab"]) h.sql(`INSERT INTO rooms (id, school_id, building_id, name, x, y, w, h) VALUES (?, 'schA', 'b', ?, 0, 0, 1, 1)`, `r${r}`, r);
  h.sql(`INSERT INTO timetable_slots (id, school_id, teacher_id, class_id, room_id, subject, weekday, start, "end") VALUES ('ts1', 'schA', 'tchA', 'clsA', 'r101', 'Maths', 2, '09:00', '09:45')`);
});
afterEach(() => vi.unstubAllGlobals());

// A full day: a cover and a room change, a hand-in to mark, a stuck student, an open doubt, a family message to approve.
function busyDay() {
  h.sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES ('tchX', 'schA', 'teacher', 'Teacher X', 'en', 0)`);
  h.sql(`INSERT INTO timetable_slots (id, school_id, teacher_id, class_id, room_id, subject, weekday, start, "end") VALUES ('ts2', 'schA', 'tchX', 'clsA', 'r102', 'Science', 2, '10:45', '11:30')`);
  h.sql(`INSERT INTO cover_requests (id, school_id, absent_teacher_id, slot_id, date, cover_teacher_id, state) VALUES ('cr1', 'schA', 'tchX', 'ts2', '2026-12-08', 'tchA', 'proposed')`);
  h.sql(`INSERT INTO room_changes (id, school_id, slot_id, date, room_id, created_by, created_at) VALUES ('rc1', 'schA', 'ts1', '2026-12-08', 'rLab', 'admA', 0)`);
  h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES ('asg', 'schA', 'clsA', 'tchA', 'Fractions', 'x', ?, 'published', 0)`, IST(7, 30) + 48 * H);
  h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('w1', 'schA', 'asg', 'stuA', 'submitted')`);
  h.sql(`INSERT INTO submissions (id, school_id, work_item_id, attempt, created_at) VALUES ('s1', 'schA', 'w1', 1, ?)`, IST(7, 0));
  h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES ('asg2', 'schA', 'clsA', 'tchA', 'Ratios', 'x', ?, 'published', 0)`, IST(7, 30) - 48 * H);
  h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state, last_activity_at) VALUES ('w2', 'schA', 'asg2', 'stuA', 'blocked', ?)`, IST(7, 30) - 30 * H);
  h.sql(`INSERT INTO reminder_decisions (id, school_id, work_item_id, rule, slot, decision, policy_version, at) VALUES ('rd1', 'schA', 'w2', 'blocked_guardian', 'x', 'pending_approval', 0, 0)`);
  h.sql(`INSERT INTO doubts (id, school_id, class_id, student_id, assignment_id, state, created_at, updated_at) VALUES ('d1', 'schA', 'clsA', 'stuA', 'asg', 'open', ?, ?)`, IST(7, 10), IST(7, 10));
}

describe("what it says", () => {
  it("a teacher's busy day: changes first, then today, feedback, help and approvals, each linked to the task", async () => {
    busyDay();
    const b = await composeBriefing(h.env, teacher, IST(7, 35));
    expect(b.changes.map((i) => i.text)).toEqual([
      "Cover at 10:45: 7-A in 102 (waiting for your yes)", "Room change: 09:00 7-A is in Lab today", "1 new doubt since your last briefing", "1 new hand-in since your last briefing",
    ]);
    expect(b.sections.map((s) => s.key)).toEqual(["today", "feedback", "help", "approvals"]);
    expect(b.sections.find((s) => s.key === "feedback")!.items).toEqual([{ text: "Fractions: 1 hand-in", href: "/teacher/work/asg" }]);
    expect(b.sections.find((s) => s.key === "approvals")!.items).toEqual([{ text: "Ratios: 1 family message waiting for approval", href: "/teacher/work/asg2/reminders" }]);
    expect(JSON.stringify(b)).not.toMatch(/Riya/); // no student names
  });

  it("a coordinator sees uncovered lessons, missing roll calls and escalations for their grades only", async () => {
    busyDay();
    h.sql(`UPDATE cover_requests SET cover_teacher_id = NULL, state = 'open'`);
    h.sql(`INSERT INTO timetable_slots (id, school_id, teacher_id, class_id, room_id, subject, weekday, start, "end") VALUES ('tsMon', 'schA', 'tchA', 'clsA', 'r101', 'Maths', 1, '09:00', '09:45')`);
    const coord = { userId: "coA", schoolId: "schA", role: "coordinator" as const, classIds: ["clsA"] };
    const b = await composeBriefing(h.env, coord, IST(7, 35));
    expect(b.changes).toEqual([{ text: "1 lesson not covered today: 10:45 7-A", href: "/coordinator/teachers" }]);
    expect(b.sections.map((s) => [s.key, s.items.map((i) => i.text)])).toEqual([
      ["rollcall", ["7-A"]], ["escalations", ["1 student stuck for over a day", "1 family message waiting for a teacher's approval"]],
    ]);
    expect((await composeBriefing(h.env, { ...coord, classIds: ["clsZ"] }, IST(7, 35))).empty).toBe(true); // not their grade
  });
});

describe("when it goes", () => {
  it("once per day in the half hour after its time, on the person's own account, with links; nothing late after an outage", async () => {
    busyDay();
    expect((await briefings(h.env, IST(7, 29), false, "schA")).sent).toBe(0);
    expect((await briefings(h.env, IST(7, 31), false, "schA")).sent).toBe(1);
    expect((await briefings(h.env, IST(7, 46), false, "schA")).sent).toBe(0); // a duplicate tick
    const text = JSON.parse(h.sql(`SELECT payload FROM outbox WHERE idem_key LIKE 'brief:tchA:%'`)[0].payload).text as string;
    expect(text).toMatch(/^Good morning, Teacher\. Today at school:\n\nNew since your last briefing:\n- Cover at 10:45/);
    expect(text).toContain("Fractions: 1 hand-in: https://app.example/teacher/work/asg");
    expect(text).toContain("The same on the web: https://app.example/briefing");
    h.sql(`DELETE FROM outbox`);
    expect((await briefings(h.env, IST(9, 0), false, "schA")).sent).toBe(0); // the ticker came back at 09:00: too late today
  });

  it("off means off; a new time is honoured; a time in quiet hours is refused", async () => {
    busyDay();
    expect(await setBriefing(h.env, teacher, { on: false })).toMatchObject({ ok: true, on: false });
    expect((await briefings(h.env, IST(7, 31), false, "schA")).sent).toBe(0);
    expect(await setBriefing(h.env, teacher, { on: true, at: "08:00" })).toMatchObject({ ok: true, on: true, at: "08:00" });
    expect((await briefings(h.env, IST(7, 31), false, "schA")).sent).toBe(0);
    expect((await briefings(h.env, IST(8, 5), false, "schA")).sent).toBe(1);
    expect(await setBriefing(h.env, teacher, { at: "06:00" })).toMatchObject({ ok: false, reason: expect.stringMatching(/quiet hours/) });
    expect(await setBriefing(h.env, { userId: "usrA", schoolId: "schA", role: "student", studentId: "stuA" }, { on: false })).toMatchObject({ ok: false });
  });

  it("a day off with nothing pending sends nothing; a teacher moved off a class stops hearing about it", async () => {
    h.sql(`DELETE FROM timetable_slots`);
    expect((await briefings(h.env, IST(7, 31), false, "schA")).sent).toBe(0);
    busyDay();
    h.sql(`DELETE FROM teacher_classes WHERE teacher_id = 'tchA'`);
    h.sql(`DELETE FROM cover_requests`); h.sql(`DELETE FROM room_changes`);
    expect((await briefings(h.env, IST(7, 31), false, "schA")).sent).toBe(0);
  });
});

describe("/briefing in chat", () => {
  it("shows today now and turns the daily message off with one tap", async () => {
    busyDay();
    let upd = 9900;
    const deliver = async (u: unknown) => { const before = h.inbound.length; await telegramWebhook(post(u), h.env); for (const m of h.inbound.slice(before)) await processInbound(h.env, m.body.inboundId); };
    await deliver(msgUpdate({ from: 502, chat: 502, text: "/briefing" }));
    const menu = JSON.parse(h.sql(`SELECT payload FROM outbox WHERE chat_id = '502' ORDER BY rowid DESC LIMIT 1`)[0].payload);
    expect(menu.text).toMatch(/Daily briefing: on, at 07:30\./);
    const off = menu.buttons.flat().find((b: { label: string }) => b.label === "Turn off daily briefing").id;
    await deliver({ update_id: upd++, callback_query: { id: "qb", from: { id: 502, is_bot: false, first_name: "T" }, data: off, message: { message_id: 1, chat: { id: 502, type: "private" } } } });
    expect(h.sql(`SELECT briefing FROM staff_prefs WHERE user_id = 'tchA'`)).toEqual([{ briefing: 0 }]);
    expect(h.sql(`SELECT action FROM audit_events WHERE action = 'briefing.settings'`)).toHaveLength(1);
  });
});
