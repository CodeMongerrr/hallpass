/// <reference types="node" />
// What happens on the web reaches chat: the right people, once, never during quiet hours, never after it went stale.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { loadSeed, testDb } from "./test-db";
import { api } from "./index";
import { announceAssignment, notifyFeedback } from "../channels/announce";
import { doubtReplies } from "../jobs/doubt-replies";
import { staleReminder } from "../jobs/reminder-check";

// Monday 22:00 IST: inside quiet hours, so every private message must be held.
const NIGHT = Date.parse("2026-12-07T22:00:00+05:30");
const DATE = "2026-12-08"; // Tuesday
let t: Awaited<ReturnType<typeof testDb>>;
let env: any;
const run = (q: string, ...p: unknown[]) => t.d1.prepare(q).bind(...p).run();
const sent = async (like: string) => (await t.d1.prepare(`SELECT idem_key AS key, chat_id AS chat, not_before AS held, payload, school_id, channel FROM outbox WHERE idem_key LIKE ? ORDER BY idem_key`).bind(like).all<any>()).results
  .map((r) => ({ ...r, text: JSON.parse(r.payload).text as string }));
const stale = (r: any) => staleReminder(env, { idem_key: r.key, chat_id: r.chat, school_id: r.school_id, channel: r.channel });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NIGHT });
  t = await testDb();
  await loadSeed(t.d1);
  env = {
    DB: t.d1, FILES: t.files, APP_URL: "http://localhost:5173", BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-1234",
    SCHOOL_LIVE: { idFromName: () => "x", get: () => ({ broadcast: async () => {} }) }, OUTBOX: { send: async () => {} },
  };
  await run(`DELETE FROM channel_identities`);
  for (const [cid, user, channel] of [["1", "usr_riya", "whatsapp"], ["2", "usr_rao", "telegram"], ["3", "usr_das", "telegram"], ["4", "usr_khan", "telegram"], ["5", "usr_iyer", "telegram"]])
    await run(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, linked_at) VALUES (?, ?, ?, 'sch_demo', 0)`, channel, cid, user).catch(async () =>
      run(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES (?, ?, ?, 'sch_demo', 0)`, channel, cid, user));
  await run(`DELETE FROM class_chats`);
  await run(`INSERT INTO class_chats (channel, chat_id, school_id, class_id, is_forum, linked_by, created_at) VALUES ('telegram', '-7', 'sch_demo', 'cls_7b', 0, 'usr_rao', 0)`);
}, 60_000);
afterEach(async () => { vi.useRealTimers(); await t.mf.dispose(); }, 30_000);

const app = new Hono().route("/api", api);
const call = (path: string, init: RequestInit = {}) => app.request(`/api${path}`, init, env);
async function as(email: string) {
  const r = await call("/auth/sign-in/email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "hallpass-demo" }) });
  const cookie = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return async (path: string, body?: unknown) => {
    const res = await call(path, { method: body ? "POST" : "GET", headers: { cookie, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    expect(res.status).toBeLessThan(300);
    return res.json() as Promise<any>;
  };
}

describe("web actions reach chat", () => {
  it("work for single students is never posted to the class chat", async () => {
    await run(`UPDATE assignment_targets SET kind = 'student', target_id = 'stu_riya' WHERE assignment_id = 'asg_fractions'`);
    await announceAssignment(env, "sch_demo", "asg_fractions");
    expect(await sent("announce:%")).toEqual([]);
    expect((await sent("assigned:%")).map((r) => r.chat)).toEqual(["1"]);
    await announceAssignment(env, "sch_demo", "asg_decimals"); // whole class: posted
    expect((await sent("announce:%")).map((r) => r.chat)).toEqual(["-7"]);
  });

  it("a student linked only on WhatsApp counts as reachable in chat", async () => {
    const rao = await as("rao@hallpass.test");
    expect(await rao("/assignments/preview", { classId: "cls_7b", targets: [{ kind: "student", id: "stu_riya" }] })).toMatchObject({ chat: 1, webOnly: 0 });
  });

  it("assigning cover tells the cover teacher and the class once; a room change does the same", async () => {
    const [rao, coord] = [await as("rao@hallpass.test"), await as("coord@hallpass.test")];
    const [first] = await rao("/cover", { date: DATE });
    const teacher = first.candidates[0].teacherId;
    await coord(`/cover/${first.id}/assign`, { coverTeacherId: teacher });
    const dm = await sent("cover:%");
    expect(dm).toHaveLength(1);
    expect(dm[0]!.held).toBeGreaterThan(NIGHT);
    expect((await sent("cover-class:%")).map((r) => r.chat)).toEqual(["-7"]);
    expect(await stale(dm[0])).toBeNull();

    const change = { slotId: first.slot.id, date: DATE, roomId: "rm_hall" };
    await coord("/room-changes", change);
    await coord("/room-changes", change); // saved twice, told once
    const room = await sent("room:%");
    expect(room.map((r) => r.key.split(":").at(-1))).toEqual([teacher]); // the cover teacher takes it that day
    expect((await sent("room-class:%")).map((r) => r.text)).toEqual([expect.stringContaining("is now in Assembly hall")]);
    expect(await stale(room[0])).toBeNull();
    vi.setSystemTime(NIGHT + 1000);
    await coord("/room-changes", { ...change, roomId: "rm_office" });
    expect(await stale(room[0])).toBe("room_changed");
    await run(`UPDATE cover_requests SET state = 'open', cover_teacher_id = NULL WHERE id = ?`, first.id);
    expect(await stale(dm[0])).toBe("cover_changed");
  });

  it("a web cancel tells students, and drops their held 'New work' message", async () => {
    await announceAssignment(env, "sch_demo", "asg_fractions");
    const [held] = await sent("assigned:asg_fractions:%");
    expect(await stale(held)).toBeNull();
    const rao = await as("rao@hallpass.test");
    await rao("/assignments/asg_fractions/transition", { event: "cancel" });
    await vi.waitFor(async () => expect(await sent("cancelled:%")).toHaveLength(1));
    const [note] = await sent("cancelled:%");
    expect(note).toMatchObject({ chat: "1", held: expect.any(Number) });
    expect(await stale(note)).toBeNull();
    expect(await stale(held)).toBe("assignment_closed");
  });

  it("feedback waits for the end of quiet hours", async () => {
    const s = await t.d1.prepare(`SELECT id FROM submissions WHERE work_item_id = 'wi_riya_geo'`).first<{ id: string }>();
    await notifyFeedback(env, "sch_demo", { id: "fb1", submissionId: s!.id, decision: "complete", body: "Good" }, "c");
    expect((await sent("feedback:%"))[0]!.held).toBeGreaterThan(NIGHT);
  });

  it("a stuck student reaches the teacher who set the work, once, and not after it was handled", async () => {
    await run(`DELETE FROM doubts`);
    const riya = await as("riya@hallpass.test");
    const d = await riya("/doubts", { assignmentId: "asg_fractions", body: "Stuck on Q3" });
    await doubtReplies(env);
    await doubtReplies(env);
    const rows = await sent("doubt-new:%");
    expect(rows.map((r) => r.chat)).toEqual(["2"]);
    expect(rows[0]!.held).toBeGreaterThan(NIGHT);
    expect(rows[0]!.text).toContain('Riya Sharma is stuck on "Fractions worksheet"');
    expect(await stale(rows[0])).toBeNull();
    await run(`UPDATE doubts SET state = 'resolved' WHERE id = ?`, d.id);
    expect(await stale(rows[0])).toBe("doubt_handled");
  });
});
