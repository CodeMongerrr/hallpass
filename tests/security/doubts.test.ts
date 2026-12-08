// Doubts in chat: a teacher's reply reaches the student once; internal notes and the student's own messages never
// do; only the student who asked can close or reopen it from a button; guardians never see doubt events live.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramWebhook } from "../../apps/app/worker/channels/gateway";
import { processInbound } from "../../apps/app/worker/channels/inbound";
import { doubtReplies, doubtButton } from "../../apps/app/worker/jobs/doubt-replies";
import { fakeTelegram, makeEnv, post, seed } from "./harness";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
const { visible } = await import("../../apps/app/worker/live/school-live");

let h: ReturnType<typeof makeEnv>;
// 2026-12-08 10:00 IST, outside quiet hours
const NOW = Date.UTC(2026, 11, 8, 4, 30);
beforeEach(() => {
  h = makeEnv(); seed(h.sql); fakeTelegram();
  h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES ('asg', 'schA', 'clsA', 'tchA', 'Ratios', 'x', ?, 'published', 0)`, NOW + 86_400_000);
  h.sql(`INSERT INTO doubts (id, school_id, class_id, student_id, assignment_id, state, created_at, updated_at) VALUES ('dA', 'schA', 'clsA', 'stuA', 'asg', 'answered', ?, ?)`, NOW - 60_000, NOW - 60_000);
  h.sql(`INSERT INTO doubts (id, school_id, class_id, student_id, state, created_at, updated_at) VALUES ('dB', 'schB', 'clsB', 'stuB', 'answered', ?, ?)`, NOW - 60_000, NOW - 60_000);
});
afterEach(() => vi.unstubAllGlobals());

const msg = (id: string, doubt: string, school: string, author: string, body: string, internal = 0, at = NOW - 30_000) =>
  h.sql(`INSERT INTO doubt_messages (id, school_id, doubt_id, author_id, body, internal, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, id, school, doubt, author, body, internal, at);
const out = () => h.sql(`SELECT chat_id, idem_key, payload FROM outbox ORDER BY rowid`).map((r) => ({ ...r, payload: JSON.parse(r.payload) }));

describe("teacher replies reach the student's chat", () => {
  it("sends a staff reply once, with buttons; skips internal notes, the student's own words and old replies", async () => {
    msg("m1", "dA", "schA", "tchA", "Cross-multiply first.");
    msg("m2", "dA", "schA", "tchA", "She rushed it", 1);
    msg("m3", "dA", "schA", "usrA", "Still confused about Q3");
    msg("m4", "dA", "schA", "tchA", "Old reply", 0, NOW - 2 * 86_400_000);
    expect(await doubtReplies(h.env, NOW)).toBe(1);
    expect(await doubtReplies(h.env, NOW + 60_000)).toBe(0);
    const o = out();
    expect(o).toHaveLength(1);
    expect(o[0]).toMatchObject({ chat_id: "501", idem_key: "doubt-reply:m1" });
    expect(o[0].payload.text).toContain('"Ratios"');
    expect(o[0].payload.text).toContain("Cross-multiply first.");
    expect(o[0].payload.buttons[0].map((b: { id: string }) => b.id)).toEqual([doubtButton("dA", "resolve"), doubtButton("dA", "reopen")]);
    expect(JSON.stringify(o)).not.toContain("She rushed it");
  });

  it("holds a reply sent in quiet hours until morning", async () => {
    const night = Date.UTC(2026, 11, 8, 16, 30); // 22:00 IST
    msg("m5", "dA", "schA", "tchA", "Look at page 4", 0, night - 1000);
    await doubtReplies(h.env, night);
    expect(h.sql(`SELECT not_before FROM outbox`)[0].not_before).toBe(Date.UTC(2026, 11, 9, 1, 30));
  });
});

let upd = 9000;
const tap = (from: number, data: string) => ({ update_id: upd++, callback_query: { id: `q${upd}`, from: { id: from, is_bot: false, first_name: "S" }, data, message: { message_id: 3, chat: { id: from, type: "private" } } } });
async function deliver(update: unknown) {
  const before = h.inbound.length;
  await telegramWebhook(post(update), h.env);
  for (const m of h.inbound.slice(before)) await processInbound(h.env, m.body.inboundId);
}
const state = (id: string) => h.sql(`SELECT state FROM doubts WHERE id = ?`, id)[0].state;

describe("Got it / Still stuck", () => {
  it("the student who asked can close it, and reopen it", async () => {
    await deliver(tap(501, doubtButton("dA", "resolve")));
    expect(state("dA")).toBe("resolved");
    await deliver(tap(501, doubtButton("dA", "reopen")));
    expect(state("dA")).toBe("open");
  });

  it("nobody else can: not the teacher's button, not a student at another school", async () => {
    await deliver(tap(601, doubtButton("dA", "resolve")));
    await deliver(tap(502, doubtButton("dA", "reopen")));
    expect(state("dA")).toBe("answered");
    await deliver(tap(501, doubtButton("dB", "resolve")));
    expect(state("dB")).toBe("answered");
  });
});

describe("live doubt events", () => {
  const e = { type: "doubt.changed", doubtId: "dA", classId: "c1", studentId: "st1", state: "open" };
  it("go to the class's teachers and coordinators and the student, never a guardian", () => {
    expect(visible({ role: "teacher", classIds: ["c1"], studentIds: [] }, e)).toBe(true);
    expect(visible({ role: "coordinator", classIds: ["c1"], studentIds: [] }, e)).toBe(true);
    expect(visible({ role: "student", classIds: [], studentIds: ["st1"] }, e)).toBe(true);
    expect(visible({ role: "student", classIds: [], studentIds: ["st2"] }, e)).toBe(false);
    expect(visible({ role: "guardian", classIds: [], studentIds: ["st1"] }, e)).toBe(false);
    expect(visible({ role: "guardian", classIds: [], studentIds: ["st1"] }, { ...e, type: "work.changed" })).toBe(true);
  });
});
