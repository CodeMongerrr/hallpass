import { describe, expect, it } from "vitest";
import { asPayload } from "./understanding";

describe("insight payload", () => {
  it("reads a well-formed payload", () => {
    const p = { summary: "S", groups: [{ issue: "Q9", students: [], evidenceIds: ["d_1"], basis: "confirmed" }] };
    expect(asPayload(p)).toEqual(p);
  });
  it("refuses anything else instead of rendering it", () => {
    expect(asPayload(null)).toBeNull();
    expect(asPayload({ summary: "S" })).toBeNull();
    expect(asPayload({ summary: "S", groups: [{ issue: "x", evidenceIds: [], basis: "maybe" }] })).toBeNull();
  });
});
