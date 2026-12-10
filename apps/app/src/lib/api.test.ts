import { describe, expect, it } from "vitest";
import { DEMO, demoMode, toApiProblem } from "./api";

describe("demo mode", () => {
  it("is off without a window, so the module loads in tests and workers", () => {
    expect(typeof location).toBe("undefined");
    expect(DEMO).toBe(false);
    expect(demoMode(true)).toBe(false);
  });
  it("is off when the build doesn't allow it, whatever the URL says", () => {
    const g = globalThis as Record<string, unknown>;
    g.location = { search: "?demo" };
    g.sessionStorage = { getItem: () => "1", setItem() {}, removeItem() {} };
    try {
      expect(demoMode(false)).toBe(false);
      expect(demoMode(true)).toBe(true);
    } finally { delete g.location; delete g.sessionStorage; }
  });
});

describe("error messages", () => {
  const res = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/problem+json" } });
  it("says an email is taken instead of blaming a race", async () => {
    const p = await toApiProblem(res(409, { title: "email_taken", code: "conflict" }));
    expect(p.message).toBe("That email already has a Hallpass account. Sign in, or use another email.");
  });
  it("keeps the generic sentence for other conflicts", async () => {
    expect((await toApiProblem(res(409, { title: "idempotency_key_in_progress", code: "conflict" }))).message).toMatch(/same time/);
  });
});
