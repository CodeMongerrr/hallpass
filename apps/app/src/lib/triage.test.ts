import { describe, expect, it } from "vitest";
import { bucketOf, triage } from "./triage";

const now = Date.parse("2026-12-08T10:00:00Z");
const d = (state: "open" | "acknowledged" | "answered" | "scheduled" | "resolved", messageCount: number, updatedAt = "2026-12-08T09:00:00Z") => ({ state, messageCount, updatedAt });

describe("teacher inbox triage", () => {
  it("puts each doubt in one bucket", () => {
    expect(bucketOf(d("open", 1), now)).toBe("new");
    expect(bucketOf(d("open", 3), now)).toBe("waiting"); // reopened or followed up
    expect(bucketOf(d("acknowledged", 1), now)).toBe("waiting");
    expect(bucketOf(d("scheduled", 2), now)).toBe("planned");
    expect(bucketOf(d("answered", 2), now)).toBe("answered");
  });
  it("drops answered and resolved doubts after a week", () => {
    expect(bucketOf(d("resolved", 2, "2026-11-30T09:00:00Z"), now)).toBeNull();
  });
  it("orders owed answers oldest first", () => {
    const t = triage([d("open", 1, "2026-12-08T09:00:00Z"), d("open", 1, "2026-12-07T09:00:00Z")], now);
    expect(t.new.map((x) => x.updatedAt)).toEqual(["2026-12-07T09:00:00Z", "2026-12-08T09:00:00Z"]);
  });
});
