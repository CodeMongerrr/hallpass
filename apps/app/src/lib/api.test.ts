import { describe, expect, it } from "vitest";
import { DEMO, demoMode } from "./api";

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
