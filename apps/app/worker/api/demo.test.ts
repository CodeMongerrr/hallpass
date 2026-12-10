import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { AuthError, ForbiddenError } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import { loadSeed, testDb } from "./test-db";
import { loadActor, repo } from "./repo";
import { demoReset, resetDemoSchool } from "./demo";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
beforeAll(async () => { env = await testDb(); db = env.db; await loadSeed(env.d1); }, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

const as = async (userId: string) => repo(db, (await loadActor(db, userId))!, { correlationId: "corr-demo" });
const count = async (sql: string) => (await env.d1.prepare(sql).first<{ n: number }>())!.n;

describe("demo cast", () => {
  it("gives one parent two children in different classes, and nothing else", async () => {
    expect((await loadActor(db, "usr_g_riya"))!.childIds!.sort()).toEqual(["stu_meera", "stu_riya"]);
    const sunita = await as("usr_g_riya");
    expect((await sunita.guardianChildren()).map((c) => `${c.firstName} ${c.className}`).sort()).toEqual(["Meera 8-A", "Riya 7-B"]);
    expect((await sunita.studentWork("stu_meera")).length).toBeGreaterThan(0);
    expect((await sunita.studentWork("stu_riya")).length).toBeGreaterThan(0);
    await expect(sunita.studentWork("stu_aarav")).rejects.toThrow(ForbiddenError);
    await expect(sunita.studentWork("stu_kabir")).rejects.toThrow(ForbiddenError);
  });

  it("lets the teacher of two classes see both, and only those", async () => {
    expect((await loadActor(db, "usr_khan"))!.classIds!.sort()).toEqual(["cls_7b", "cls_8a"]);
    const khan = await as("usr_khan");
    expect(new Set((await khan.listAssignments()).map((a) => a.classId))).toEqual(new Set(["cls_7b", "cls_8a"]));
    expect((await khan.listStudents("cls_8a")).map((s) => s.name)).toEqual(["Kabir Mehta", "Meera Sharma"]);
  });
});

describe("demo story", () => {
  it("flags one student for attendance under the agreed policy", async () => {
    const concerns = await (await as("usr_rao")).attendanceConcerns({ kind: "student", classId: "cls_7b" });
    expect(concerns).toEqual([expect.objectContaining({ subjectId: "stu_aarav", reasons: ["low_percent", "absent_streak"], percent: 50, streak: 3 })]);
    expect(await (await as("usr_das")).attendanceConcerns({ kind: "student", classId: "cls_8a" })).toEqual([]);
  });

  it("has today's 7-B Maths lesson waiting for completion on a school day", async () => {
    const day = Number((await env.d1.prepare("SELECT strftime('%w', 'now', '+330 minutes') AS d").first<{ d: string }>())!.d);
    const lessons = await (await as("usr_rao")).listLessons({ classId: "cls_7b" });
    if (day === 0 || day === 6) expect(lessons).toEqual([]);
    else expect(lessons).toEqual([expect.objectContaining({ id: "les_today_7b", status: "planned", start: "09:00", subject: "Maths", topic: "Equivalent fractions" })]);
  });

  it("has one blocked doubt that the teacher sees and the work item waits on", async () => {
    const inbox = await (await as("usr_rao")).listDoubts({ classId: "cls_7b", state: "open" });
    expect(inbox).toEqual([expect.objectContaining({ id: "dbt_aarav_fr", studentName: "Aarav Shah", assignmentTitle: "Fractions worksheet", studentUserId: "usr_aarav" })]);
    expect((await db.query.workItems.findFirst({ where: eq(t.workItems.id, "wi_aarav_fr") }))).toMatchObject({ state: "blocked", blockedDoubtId: "dbt_aarav_fr" });
  });
});

describe("demo reset", () => {
  it("is refused outside dev and staging, and without the ops token", async () => {
    const req = (token?: string) => new Request("https://x/ops/demo/reset", { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {} });
    for (const ENVIRONMENT of ["production", undefined, "Dev"]) {
      await expect(demoReset(req("tok"), { DB: env.d1, OPS_TOKEN: "tok", ENVIRONMENT } as never, "c")).rejects.toThrow(ForbiddenError);
    }
    await expect(demoReset(req(), { DB: env.d1, OPS_TOKEN: "tok", ENVIRONMENT: "staging" } as never, "c")).rejects.toThrow(AuthError);
    await expect(demoReset(req("wrong"), { DB: env.d1, OPS_TOKEN: "tok", ENVIRONMENT: "staging" } as never, "c")).rejects.toThrow(AuthError);
  });

  it("restores the seed, keeps real chat links and the rotated password, and audits", async () => {
    const works = await count("SELECT count(*) AS n FROM work_items WHERE school_id = 'sch_demo'");
    await env.d1.prepare("INSERT INTO outbox (id, idem_key, school_id, correlation_id, channel, chat_id, payload, status, attempts, created_at) VALUES ('ob1', 'k1', 'sch_demo', 'c', 'telegram', '1', '{}', 'pending', 0, 0)").run();
    const outboxBefore = await count("SELECT count(*) AS n FROM outbox");
    await env.d1.prepare("INSERT INTO reminder_decisions (id, school_id, work_item_id, rule, slot, decision, policy_version, at) VALUES ('rd1', 'sch_demo', 'wi_aarav_geo', 'T-24h', 'x', 'send', 1, 0), ('rd2', 'sch_demo', 'b8f0c1d2-real-item', 'T-24h', 'x', 'send', 1, 0)").run();
    // A demo day: someone submits, a test assignment appears, a real tester is linked and switched to a persona,
    // and staging has rotated every password.
    await env.d1.prepare("UPDATE work_items SET state = 'completed' WHERE id = 'wi_riya_fr'").run();
    await env.d1.prepare("INSERT INTO briefs (id, school_id, class_id, author_id, pasted_text, state, created_at, updated_at) VALUES ('br_demo', 'sch_demo', 'cls_7b', 'usr_rao', 'x', 'published', 0, 0)").run(); // its assignment goes in the reset, so it must too
    await (await as("usr_rao")).createAssignment({ classId: "cls_7b", title: "Made during the demo", instructions: "x", dueAt: "2026-12-20T10:00:00+05:30" });
    await env.d1.prepare("INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES ('usr_tester', 'sch_demo', 'teacher', 'Real tester', 'en', 0)").run();
    await db.insert(t.channelIdentities).values({ channel: "telegram", channelUserId: "tg_real", userId: "usr_tester", schoolId: "sch_demo", personaUserId: "usr_riya" });
    await env.d1.prepare("UPDATE auth_account SET password = 'rotated-hash' WHERE userId IN (SELECT id FROM users WHERE school_id = 'sch_demo')").run();
    await env.d1.prepare("DELETE FROM auth_account WHERE userId = 'usr_kabir'").run(); // as if Kabir's login came with this reset

    expect(await demoReset(new Request("https://x", { method: "POST", headers: { authorization: "Bearer tok" } }), { DB: env.d1, OPS_TOKEN: "tok", ENVIRONMENT: "staging" } as never, "corr-reset")).toMatchObject({ ok: true });

    expect(await count("SELECT count(*) AS n FROM work_items WHERE school_id = 'sch_demo'")).toBe(works);
    expect((await db.query.workItems.findFirst({ where: eq(t.workItems.id, "wi_riya_fr") }))!.state).toBe("in_progress");
    expect(await count("SELECT count(*) AS n FROM assignments WHERE title = 'Made during the demo'")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM briefs WHERE id = 'br_demo'")).toBe(0);
    expect(await db.query.channelIdentities.findFirst({ where: eq(t.channelIdentities.channelUserId, "tg_real") })).toMatchObject({ userId: "usr_tester", personaUserId: "usr_riya" });
    expect(await count("SELECT count(*) AS n FROM users WHERE id = 'usr_tester'")).toBe(1);
    const pw = await env.d1.prepare("SELECT DISTINCT password FROM auth_account WHERE userId IN (SELECT id FROM users WHERE school_id = 'sch_demo')").all<{ password: string }>();
    expect(pw.results.map((x) => x.password)).toEqual(["rotated-hash"]); // Kabir's fresh login took the rotated hash too
    expect(await count("SELECT count(*) AS n FROM audit_events WHERE action = 'demo.reset' AND correlation_id = 'corr-reset'")).toBe(1);
    expect(await count("SELECT count(*) AS n FROM outbox")).toBe(outboxBefore); // operational rows are left alone
    expect((await env.d1.prepare("SELECT id FROM reminder_decisions ORDER BY id").all<{ id: string }>()).results.map((x) => x.id)).toEqual(["rd2", "rd_demo_riya_dec", "rd_demo_riya_geo"]); // seeded items only, plus the seed's own demo rows
    // Running it twice lands in the same place.
    await resetDemoSchool(env.d1, "corr-reset-2");
    expect(await count("SELECT count(*) AS n FROM work_items WHERE school_id = 'sch_demo'")).toBe(works);
  });
});
