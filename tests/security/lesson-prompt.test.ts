// Lesson prompt: asked once, five minutes after the period, only to the class's teacher on Telegram; never late,
// never when cover was assigned; the buttons and a notes reply only work for that teacher.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramWebhook } from "../../apps/app/worker/channels/gateway";
import { processInbound } from "../../apps/app/worker/channels/inbound";
import { deps } from "../../apps/app/worker/channels/deps";
import { lessonPrompts, lessonButton } from "../../apps/app/worker/jobs/lesson-prompt";
import { fakeTelegram, makeEnv, msgUpdate, post, seed } from "./harness";

let h: ReturnType<typeof makeEnv>;
let api: ReturnType<typeof fakeTelegram>;
const PDF = new TextEncoder().encode("%PDF-1.4 notes");
// Tuesday 2026-12-08 in IST. Period 09:00-09:45 IST ends at 04:15 UTC; the prompt is due from 04:20 UTC.
const at = (h: number, m: number) => Date.UTC(2026, 11, 8, h, m);
const original = { ...deps };
beforeEach(() => {
  h = makeEnv(); seed(h.sql);
  let n = 0;
  api = fakeTelegram((m) => {
    if (m === "getFile") return { json: { ok: true, result: { file_path: "documents/x", file_size: PDF.byteLength } } };
    if (m === "download") return { bytes: new TextEncoder().encode(`%PDF-1.4 notes ${n++}`) }; // each file its own bytes
  });
  deps.handle = async () => {};
  h.sql(`INSERT INTO buildings (id, school_id, name) VALUES ('b', 'schA', 'Main')`);
  h.sql(`INSERT INTO rooms (id, school_id, building_id, name, x, y, w, h) VALUES ('r', 'schA', 'b', '101', 0, 0, 1, 1)`);
  h.sql(`INSERT INTO timetable_slots (id, school_id, teacher_id, class_id, room_id, subject, weekday, start, "end") VALUES ('slot', 'schA', 'tchA', 'clsA', 'r', 'Maths', 2, '09:00', '09:45')`);
});
afterEach(() => { Object.assign(deps, original); vi.unstubAllGlobals(); });

const asks = () => h.sql(`SELECT chat_id, idem_key, payload FROM outbox WHERE idem_key LIKE 'lesson-ask:%'`).map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
const lesson = () => h.sql(`SELECT id, status, asked_at, notes_document_id FROM lessons WHERE slot_id = 'slot'`)[0];

describe("asking", () => {
  it("asks the teacher once, five minutes after the period ends, never before", async () => {
    expect(await lessonPrompts(h.env, at(4, 19))).toBe(0);
    expect(await lessonPrompts(h.env, at(4, 20))).toBe(1);
    expect(await lessonPrompts(h.env, at(4, 21))).toBe(0);
    const a = asks();
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ chat_id: "502" });
    expect(a[0].payload.text).toContain("7-A Maths (09:00-09:45)");
    expect(a[0].payload.buttons[0].map((b: { id: string }) => b.id)).toEqual(["completed", "partial", "not_held"].map((s) => lessonButton(lesson().id, s as "completed")));
    expect(lesson().asked_at).toBe(at(4, 20));
  });

  it("does not ask late, or when cover was assigned, or when the teacher already answered on the web", async () => {
    expect(await lessonPrompts(h.env, at(5, 20))).toBe(0); // over an hour late
    h.sql(`INSERT INTO cover_requests (id, school_id, slot_id, date, absent_teacher_id, state) VALUES ('cr', 'schA', 'slot', '2026-12-08', 'tchA', 'assigned')`);
    expect(await lessonPrompts(h.env, at(4, 20))).toBe(0);
    h.sql(`DELETE FROM cover_requests`);
    h.sql(`INSERT INTO lessons (id, school_id, class_id, slot_id, date, teacher_id, status, answered_at, created_at) VALUES ('L', 'schA', 'clsA', 'slot', '2026-12-08', 'tchA', 'completed', 1, 0)`);
    expect(await lessonPrompts(h.env, at(4, 20))).toBe(0);
    expect(asks()).toHaveLength(0);
  });
});

let upd = 9500;
const tap = (from: number, data: string) => ({ update_id: upd++, callback_query: { id: `q${upd}`, from: { id: from, is_bot: false, first_name: "T" }, data, message: { message_id: 3, chat: { id: from, type: "private" } } } });
async function deliver(update: unknown) {
  const before = h.inbound.length;
  await telegramWebhook(post(update), h.env);
  for (const m of h.inbound.slice(before)) await processInbound(h.env, m.body.inboundId);
}

describe("answering", () => {
  beforeEach(async () => {
    await lessonPrompts(h.env, at(4, 20));
    h.sql(`UPDATE outbox SET status = 'sent', provider_message_id = '777' WHERE idem_key LIKE 'lesson-ask:%'`);
  });

  it("the teacher's tap marks the lesson; a student's or another school's teacher's tap does not", async () => {
    await deliver(tap(501, lessonButton(lesson().id, "not_held")));
    await deliver(tap(602, lessonButton(lesson().id, "not_held")));
    expect(lesson().status).toBe("planned");
    await deliver(tap(502, lessonButton(lesson().id, "partial")));
    expect(lesson().status).toBe("partial");
  });

  it("a file sent as a reply to the prompt becomes the class's notes; the same file elsewhere does not", async () => {
    await deliver(msgUpdate({ from: 502, chat: 502, extra: { document: { file_id: "F1", mime_type: "application/pdf", file_name: "n.pdf" } } }));
    expect(lesson().notes_document_id).toBeNull();
    await deliver(msgUpdate({ from: 502, chat: 502, extra: { document: { file_id: "F2", mime_type: "application/pdf", file_name: "n.pdf" }, reply_to_message: { message_id: 777, date: 1, chat: { id: 502, type: "private" } } } }));
    expect(lesson().notes_document_id).not.toBeNull();
    expect(h.sql(`SELECT type, owner_id FROM documents WHERE id = ?`, lesson().notes_document_id)[0]).toEqual({ type: "notes", owner_id: "clsA" });
  });

  it("a student replying to a teacher's prompt id in their own chat attaches nothing", async () => {
    await deliver(msgUpdate({ from: 501, chat: 501, extra: { document: { file_id: "F3", mime_type: "application/pdf", file_name: "n.pdf" }, reply_to_message: { message_id: 777, date: 1, chat: { id: 501, type: "private" } } } }));
    expect(lesson().notes_document_id).toBeNull();
  });
});
