import { describe, expect, it } from "vitest";
import { DICT, LANGS, homeSummary, t } from "./translate";

const now = Date.parse("2026-12-08T10:00:00Z");
const day = 86_400_000;

describe("homeSummary", () => {
  it("never calls a child all caught up while work is open (staging regression: Riya)", () => {
    // Riya on the demo: one in progress, one handed in, one sent back for a fix, all due later.
    const riya = [{ state: "in_progress" as const, dueAt: now + 2 * day }, { state: "submitted" as const, dueAt: now + 3 * day }, { state: "revision_requested" as const, dueAt: now + 5 * day }];
    expect(homeSummary(riya, now)).toEqual({ key: "homeFix", n: 1 });
    expect(t("en", "homeFix", { name: "Riya", n: 1 })).toBe("Riya: the teacher asked for a small fix on 1 piece of work.");
  });
  it("puts overdue first, then fixes, then work to do, then all caught up", () => {
    expect(homeSummary([{ state: "assigned", dueAt: now - day }, { state: "revision_requested", dueAt: now + day }], now)).toEqual({ key: "homeBehind", n: 1 });
    expect(homeSummary([{ state: "assigned", dueAt: now + day }, { state: "blocked", dueAt: now + day }], now)).toEqual({ key: "homeOpen", n: 2 });
    expect(homeSummary([{ state: "completed", dueAt: now - day }, { state: "submitted", dueAt: now - day }], now)).toEqual({ key: "homeOnTrack", n: 0 });
    expect(homeSummary([], now)).toEqual({ key: "homeOnTrack", n: 0 });
  });
  it("has every new line in every language", () => {
    for (const [lang] of LANGS) for (const k of ["homeFix", "homeOpen", "homeOnTrack"] as const) expect(DICT[lang][k]).toContain("{name}");
  });
});
