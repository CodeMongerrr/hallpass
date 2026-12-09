// #79: the weekly family digest. One card per guardian, child and week; a chat copy only when the family still gets
// messages about that child and their cadence is weekly; built from what a family may see and nothing else.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, fakeClient } from "../../packages/ai/src";
import { familyDigests } from "../../apps/app/worker/jobs/family-digest";
import { makeEnv, seed } from "./harness";

const SUN = Date.UTC(2026, 11, 13, 12, 35); // Sunday 13 Dec 2026, 18:05 IST
const H = 3_600_000;
let h: ReturnType<typeof makeEnv>;
const down = () => createHarness(h.env as never, { client: fakeClient(() => { throw new Error("model down"); }) }); // the plain template
const cards = (g = "gA") => h.sql(`SELECT student_id AS s, text, language, source, note, todo FROM family_digests WHERE guardian_id = ? ORDER BY student_id`, g).map((r) => ({ ...r, todo: JSON.parse(r.todo) as string[] }));
const chat = () => h.sql(`SELECT chat_id, payload FROM outbox WHERE idem_key LIKE 'digest-week:%' ORDER BY rowid`).map((r) => ({ chat: r.chat_id, ...JSON.parse(r.payload) }));

beforeEach(() => {
  h = makeEnv(); seed(h.sql);
  (h.env as any).APP_URL = "https://app.example";
  // Two children in class A (Riya A and Kid Two), one guardian linked to both, on Telegram 777.
  h.sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES ('usr2', 'schA', 'student', 'Kid Two', 'en', 0), ('gA', 'schA', 'guardian', 'Parent', 'en', 0), ('gX', 'schA', 'guardian', 'Other', 'en', 0)`);
  h.sql(`INSERT INTO students (id, school_id, class_id, user_id, name, roster_key) VALUES ('stu2', 'schA', 'clsA', 'usr2', 'Kid Two', 'kid2')`);
  h.sql(`INSERT INTO student_guardians (school_id, student_id, guardian_id, opted_in_at) VALUES ('schA', 'stuA', 'gA', 1), ('schA', 'stu2', 'gA', 1)`);
  h.sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', '777', 'gA', 'schA', 0)`);
  h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES ('a1', 'schA', 'clsA', 'tchA', 'Fractions', 'x', ?, 'published', 0), ('a2', 'schA', 'clsA', 'tchA', 'Ratios', 'x', ?, 'published', 0)`, SUN - 24 * H, SUN + 48 * H);
  h.sql(`INSERT INTO work_items (id, school_id, assignment_id, student_id, state) VALUES ('w1', 'schA', 'a1', 'stuA', 'assigned'), ('w2', 'schA', 'a2', 'stuA', 'in_progress'), ('w3', 'schA', 'a1', 'stu2', 'completed')`);
});

describe("weekly cards and chat copies", () => {
  it("Sunday evening: one card per child, a chat copy each with Seen, only what a family may see; a repeat tick makes nothing", async () => {
    const r = await familyDigests(h.env, SUN, false, "schA", down());
    expect(r).toEqual({ cards: 2, sent: 2 });
    expect(await familyDigests(h.env, SUN + 15 * 60_000, false, "schA", down())).toEqual({ cards: 0, sent: 0 }); // the next tick, same week
    const riya = cards().find((c) => c.s === "stuA")!;
    expect(riya).toMatchObject({ source: "template", language: "en", note: null });
    expect(riya.text).toContain("Weekly update for Riya");
    expect(riya.todo).toEqual(['Ask Riya to hand in "Fractions" (was due Sat, 12 Dec).', expect.stringMatching(/^"Ratios" is due .*: a good time to ask how it's going\.$/)]);
    expect(riya.text + riya.todo.join()).not.toMatch(/Kid Two|Kid/); // no other child
    const copies = chat();
    expect(copies.map((c) => c.chat)).toEqual(["777", "777"]);
    expect(copies[0]!.text).toMatch(/What you can do:\n- /);
    expect(copies[0]!.text).toContain("All updates: https://app.example/guardian/updates");
    expect(copies[0]!.buttons[0][0].id).toMatch(/^p:dig:seen:[\w-]+$/);
  });

  it("not on Sunday evening: nothing; another guardian is never given these cards", async () => {
    expect(await familyDigests(h.env, SUN - 18 * H, false, "schA", down())).toEqual({ cards: 0, sent: 0 }); // Sunday 00:05
    await familyDigests(h.env, SUN, false, "schA", down());
    expect(cards("gX")).toEqual([]);
  });

  it("web only: the card, no chat copy. Paused for one child: that child's card, but chat only for the other", async () => {
    h.sql(`INSERT INTO guardian_prefs (user_id, school_id, digest, updated_at) VALUES ('gA', 'schA', 'web_only', 0)`);
    expect(await familyDigests(h.env, SUN, false, "schA", down())).toEqual({ cards: 2, sent: 0 });
    h.sql(`DELETE FROM family_digests`); h.sql(`DELETE FROM guardian_prefs`);
    h.sql(`UPDATE student_guardians SET messages_paused_at = 1 WHERE student_id = 'stu2'`);
    expect(await familyDigests(h.env, SUN, false, "schA", down())).toEqual({ cards: 2, sent: 1 });
    expect(chat()).toHaveLength(1);
  });

  it("a child the family no longer has consent for gets no card", async () => {
    h.sql(`UPDATE student_guardians SET opted_in_at = NULL WHERE student_id = 'stu2'`);
    expect(await familyDigests(h.env, SUN, false, "schA", down())).toEqual({ cards: 1, sent: 1 });
    expect(cards().map((c) => c.s)).toEqual(["stuA"]);
  });

  it("a language we can't write is said plainly, in readable English", async () => {
    h.sql(`UPDATE users SET locale = 'mr' WHERE id = 'gA'`);
    await familyDigests(h.env, SUN, false, "schA", down());
    expect(cards()[0]).toMatchObject({ language: "en", note: "language_unavailable:mr" });
    expect(chat()[0]!.text).toContain("This is in English because your language isn't available for updates yet.");
  });
});
