import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ForbiddenError } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import { loadSeed, testDb } from "./test-db";
import { PERSONAS, channelUser, loadActor, repo, switchPersona } from "./repo";
import { deps } from "../channels/deps";
import { personaOn } from "../channels/persona";
import "./wire";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
const DEV = { ENVIRONMENT: "dev" };
const tester = { channel: "telegram", channelUserId: "tg_tester", correlationId: "corr-persona" };
beforeAll(async () => {
  env = await testDb(); db = env.db;
  await loadSeed(env.d1);
  // A real tester, linked as the 7-B teacher.
  await db.insert(t.channelIdentities).values({ channel: "telegram", channelUserId: "tg_tester", userId: "usr_rao", schoolId: "sch_demo" });
}, 30_000); // Miniflare start-up is slow under load
afterAll(async () => { await env.mf.dispose(); }, 30_000);
const envRef = () => env;

const identity = () => db.query.channelIdentities.findFirst({ where: and(eq(t.channelIdentities.channel, "telegram"), eq(t.channelIdentities.channelUserId, "tg_tester")) });
const audits = () => db.select().from(t.auditEvents).where(eq(t.auditEvents.action, "persona.switch"));

describe("persona switch", () => {
  it("does not exist outside dev: unknown command, denied in the audit log, link unchanged", async () => {
    for (const e of [{}, { ENVIRONMENT: "production" }, { ENVIRONMENT: "prod" }, { ENVIRONMENT: "Dev" }, { ENVIRONMENT: "staging " }]) {
      expect(await switchPersona(db, e, { ...tester, persona: "riya" })).toEqual({ ok: false, reason: "unknown_command" });
    }
    expect(await identity()).toMatchObject({ userId: "usr_rao", personaUserId: null });
    const a = await audits();
    expect(a).toHaveLength(5);
    expect(a.every((x) => x.outcome === "denied" && (x.detail as { reason: string }).reason === "unknown_command" && x.actorId === "usr_rao")).toBe(true);
  });

  it("re-points the link in dev, labels it, and audits who switched to whom", async () => {
    const r = await switchPersona(db, DEV, { ...tester, persona: "Student Riya" });
    expect(r).toEqual({ ok: true, testingAs: "Student Riya (7-B)", userId: "usr_riya", schoolId: "sch_demo" });
    expect(await channelUser(db, DEV, "telegram", "tg_tester")).toMatchObject({ userId: "usr_riya", realUserId: "usr_rao", testingAs: "Student Riya (7-B)" });
    expect(await identity()).toMatchObject({ userId: "usr_rao", personaUserId: "usr_riya" });
    expect((await audits()).at(-1)).toMatchObject({ outcome: "ok", actorId: "usr_rao", detail: { persona: "riya", to: "usr_riya", channel: "telegram" } });
  });

  it("works on staging with the label and an audit row", async () => {
    const before = (await audits()).length;
    expect(await switchPersona(db, { ENVIRONMENT: "staging" }, { ...tester, persona: "meera" })).toMatchObject({ ok: true, testingAs: "Student Meera (8-A)" });
    expect(await channelUser(db, { ENVIRONMENT: "staging" }, "telegram", "tg_tester")).toMatchObject({ userId: "usr_meera", testingAs: "Student Meera (8-A)" });
    expect(await channelUser(db, { ENVIRONMENT: "production" }, "telegram", "tg_tester")).toMatchObject({ userId: "usr_rao", testingAs: null });
    expect((await audits()).length).toBe(before + 1);
    await switchPersona(db, { ENVIRONMENT: "staging" }, { ...tester, persona: "riya" }); // back to the state later tests expect
  });

  it("ignores a leftover persona once ENVIRONMENT is not dev", async () => {
    expect(await channelUser(db, {}, "telegram", "tg_tester")).toEqual({ userId: "usr_rao", realUserId: "usr_rao", schoolId: "sch_demo", testingAs: null });
  });

  it("keeps scoping: as Riya you see Riya's work and not Aarav's", async () => {
    const actor = (await loadActor(db, (await channelUser(db, DEV, "telegram", "tg_tester"))!.userId))!;
    const r = repo(db, actor, { correlationId: "corr-persona" });
    const mine = await r.studentWork("stu_riya");
    expect(new Set(mine.map((w) => w.state))).toEqual(new Set(["in_progress", "submitted", "revision_requested", "completed"]));
    await expect(r.studentWork("stu_aarav")).rejects.toThrow(ForbiddenError);
    await expect(r.listStudents("cls_7b")).rejects.toThrow(ForbiddenError);
  });

  it("switches between personas without losing the real link, and /as me goes back", async () => {
    await switchPersona(db, DEV, { ...tester, persona: "parent of riya" });
    expect(await identity()).toMatchObject({ userId: "usr_rao", personaUserId: "usr_g_riya" });
    const parent = repo(db, (await loadActor(db, "usr_g_riya"))!, { correlationId: "c" });
    expect((await parent.studentWork("stu_riya")).every((w) => w.feedback === undefined)).toBe(true);
    expect(await switchPersona(db, DEV, { ...tester, persona: "me" })).toMatchObject({ ok: true, testingAs: null, userId: "usr_rao" });
    expect(await identity()).toMatchObject({ userId: "usr_rao", personaUserId: null });
    expect((await channelUser(db, DEV, "telegram", "tg_tester"))!.testingAs).toBeNull();
  });

  it("refuses unknown personas, unlinked users and personas from another school", async () => {
    expect(await switchPersona(db, DEV, { ...tester, persona: "principal" })).toMatchObject({ ok: false, reason: "unknown_persona" });
    expect(await switchPersona(db, DEV, { ...tester, channelUserId: "nobody", persona: "riya" })).toEqual({ ok: false, reason: "not_linked" });
    await db.batch([
      db.insert(t.schools).values({ id: "sch_other", name: "Other" }),
      db.insert(t.users).values({ id: "usr_other", schoolId: "sch_other", role: "teacher", name: "Other teacher" }),
      db.insert(t.channelIdentities).values({ channel: "discord", channelUserId: "dc_other", userId: "usr_other", schoolId: "sch_other" }),
    ]);
    expect(await switchPersona(db, DEV, { channel: "discord", channelUserId: "dc_other", persona: "admin", correlationId: "c" })).toEqual({ ok: false, reason: "other_school" });
    expect((await db.query.channelIdentities.findFirst({ where: eq(t.channelIdentities.channelUserId, "dc_other") }))!.userId).toBe("usr_other");
  });

  it("is wired into the channel seam: /as is refused without ENVIRONMENT=dev, works with it", async () => {
    await switchPersona(db, DEV, { ...tester, persona: "me" }); // start from the real link
    const a = { ...tester, persona: "student", correlationId: "corr-wire" };
    const env = (extra: object) => ({ DB: envRef().d1, ...extra }) as unknown as Env;
    expect(await deps.switchPersona(env({}), a)).toEqual({ ok: false, reason: "unknown_command" });
    expect(await deps.switchPersona(env({ ENVIRONMENT: "prod" }), a)).toEqual({ ok: false, reason: "unknown_command" });
    expect(await deps.switchPersona(env({ ENVIRONMENT: "dev" }), a)).toMatchObject({ ok: true, testingAs: "Student Riya (7-B)" });
    expect(await deps.switchPersona(env({ ENVIRONMENT: "dev" }), { ...a, persona: "parent" })).toMatchObject({ ok: true, testingAs: "Parent Sunita (Riya and Meera)" });
  });

  it("seeds every persona and every work state", async () => {
    const states = await env.d1.prepare("SELECT DISTINCT state FROM work_items WHERE school_id = 'sch_demo'").all<{ state: string }>();
    expect(states.results.map((x) => x.state).sort()).toEqual(["assigned", "blocked", "completed", "in_progress", "revision_requested", "submitted"]);
    const asg = await env.d1.prepare("SELECT DISTINCT state FROM assignments WHERE school_id = 'sch_demo'").all<{ state: string }>();
    expect(asg.results.map((x) => x.state).sort()).toEqual(["draft", "pending_approval", "published"]);
    expect(Object.keys(PERSONAS)).toHaveLength(10); // a WhatsApp list holds ten rows
    for (const { userId } of Object.values(PERSONAS)) expect(await loadActor(db, userId)).not.toBeNull();
    expect((await loadActor(db, "usr_das"))!.classIds).toEqual(["cls_8a"]);
  });
});

describe("channel persona gate", () => {
  it("matches the API: on for dev and staging only", () => {
    for (const [v, on] of [["dev", true], ["staging", true], ["production", false], [undefined, false], ["Dev", false], ["staging ", false]] as const) {
      expect(personaOn({ ENVIRONMENT: v } as unknown as Env)).toBe(on);
    }
  });
});

