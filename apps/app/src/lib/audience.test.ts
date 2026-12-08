import { describe, expect, it } from "vitest";
import { gone, preview, resolve, targets, type Group } from "./audience";

const students = [
  { id: "a", classId: "c1", linked: true }, { id: "b", classId: "c1", linked: false },
  { id: "c", classId: "c1", linked: true }, { id: "x", classId: "c2", linked: true },
];
const groups: Group[] = [
  { id: "g1", classId: "c1", name: "One", studentIds: ["a", "b"], inUse: 0 },
  { id: "g2", classId: "c1", name: "Two", studentIds: ["b", "c", "x"], inUse: 0 },
  { id: "g3", classId: "c2", name: "Other class", studentIds: ["x"], inUse: 0 },
];

describe("audience", () => {
  it("whole class is everyone in the class", () => expect(resolve({ mode: "class" }, "c1", students, groups).sort()).toEqual(["a", "b", "c"]));
  it("overlapping groups reach each student once, never outside the class", () =>
    expect(resolve({ mode: "groups", groupIds: ["g1", "g2", "g3"] }, "c1", students, groups).sort()).toEqual(["a", "b", "c"]));
  it("chosen students drop anyone who left the class", () => {
    const a = { mode: "students" as const, studentIds: ["a", "x", "a"] };
    expect(resolve(a, "c1", students, groups)).toEqual(["a"]);
    expect(gone(a, "c1", students)).toEqual(["x"]);
  });
  it("preview splits chat and web only", () => expect(preview(["a", "b", "c"], students)).toEqual({ total: 3, chat: 2, webOnly: 1 }));
  it("targets match the API", () => {
    expect(targets({ mode: "class" }, "c1")).toEqual([{ kind: "class", id: "c1" }]);
    expect(targets({ mode: "groups", groupIds: ["g1"] }, "c1")).toEqual([{ kind: "group", id: "g1" }]);
  });
});
