/// <reference types="node" />
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { loadSeed, testDb } from "./test-db";
import { api } from "./index";
import type { Me, Whereabouts } from "./types";

// The real Hono API over the seeded D1: Better Auth sign-in, cookie session, scoped endpoints.
let env: Awaited<ReturnType<typeof testDb>>;
let bindings: Record<string, unknown>;
beforeAll(async () => {
  env = await testDb();
  await loadSeed(env.d1);
  bindings = {
    DB: env.d1, FILES: env.files, APP_URL: "http://localhost:5173", BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-1234",
    SCHOOL_LIVE: { idFromName: () => "x", get: () => ({ broadcast: async () => {} }) },
  };
});
afterAll(async () => { await env.mf.dispose(); });

const app = new Hono().route("/api", api); // mounted as worker/index.ts mounts it
const call = (path: string, init: RequestInit = {}) => app.request(`/api${path}`, init, bindings);
async function signIn(email: string) {
  const r = await call("/auth/sign-in/email", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "hallpass-demo" }) });
  expect(r.status).toBe(200);
  return r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

describe("HTTP API on the seed", () => {
  it("refuses without a session, as problem+json", async () => {
    const r = await call("/me");
    expect(r.status).toBe(401);
    expect(r.headers.get("content-type")).toContain("application/problem+json");
    expect(await r.json()).toMatchObject({ code: "unauthenticated" });
  });

  it("signs a seeded teacher in and serves their scoped data", async () => {
    const cookie = await signIn("rao@hallpass.test");
    const me = (await (await call("/me", { headers: { cookie } })).json()) as Me;
    expect(me).toMatchObject({ user: { role: "teacher" }, school: { name: "Hallpass Demo School" } });
    expect(me.classIds).toEqual(["cls_7b"]);
    const t = (await (await call("/tracker?at=2026-12-07T09:20:00%2B05:30", { headers: { cookie } })).json()) as Whereabouts[];
    expect(t.find((w) => w.teacherId === "usr_rao")).toMatchObject({ status: "in_class", roomId: "rm_7b", source: "timetable" });
  });

  it("denies a student the tracker and blocks cross-site writes", async () => {
    const cookie = await signIn("riya@hallpass.test");
    expect((await call("/tracker", { headers: { cookie } })).status).toBe(403);
    const r = await call("/work/wi_riya_fr/transition", { method: "POST", headers: { cookie, origin: "https://evil.test", "content-type": "application/json" }, body: JSON.stringify({ event: "stuck" }) });
    expect(r.status).toBe(403);
    const ok = await call("/work/wi_riya_fr/transition", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ event: "stuck", reason: "Q3" }) });
    expect(await ok.json()).toMatchObject({ state: "blocked" });
  });

  it("stores a demo request with an audit row that holds no name or phone", async () => {
    const bad = await call("/demo-requests", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "A", school: "S", role: "teacher", phone: "nope", turnstileToken: "x" }) });
    expect(bad.status).toBe(400);
    const r = await call("/demo-requests", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Kavya Rao", school: "Sunrise Public School", role: "principal", phone: "+91 98450 12345", email: "", turnstileToken: "x" }) });
    expect(r.status).toBe(201);
    const { id } = (await r.json()) as { id: string };
    expect(await env.d1.prepare("SELECT school FROM demo_requests WHERE id = ?").bind(id).first()).toEqual({ school: "Sunrise Public School" });
    const audit = await env.d1.prepare("SELECT detail FROM audit_events WHERE resource_id = ?").bind(id).first<{ detail: string }>();
    expect(audit!.detail).not.toMatch(/Kavya|98450/);
  });

  it("registers a new school and signs the admin in", async () => {
    const r = await call("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ schoolName: "New School", adminName: "Head", email: "head@new.test", password: "longenough1", turnstileToken: "x" }) });
    expect(r.status).toBe(201);
    const cookie = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const me = (await (await call("/me", { headers: { cookie } })).json()) as Me;
    expect(me).toMatchObject({ user: { role: "admin" }, school: { name: "New School" } });
    expect(await (await call("/classes", { headers: { cookie } })).json()).toEqual([]);
  });
});
