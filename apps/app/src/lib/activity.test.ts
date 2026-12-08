import { describe, expect, it } from "vitest";
import { describeActivity } from "./activity";

describe("Activity descriptions", () => {
  it("describes roster changes and counts in the school's terms", () => {
    expect(describeActivity({
      actorKind: "user", actorName: "Anita", action: "roster.import", outcome: "ok",
      detail: { created: 1, skipped: 2, merged: 0, guardianPhone: "private" },
    }, "7-B")).toEqual({
      sentence: "Anita imported the roster for Class 7-B.",
      note: "1 student added, 2 skipped.",
    });
  });

  it("explains a blocked action without printing the permission code", () => {
    expect(describeActivity({
      actorKind: "user", actorName: "Ms. Rao", action: "assignment.create", outcome: "denied",
      detail: JSON.stringify({ reason: "not_your_class", role: "teacher" }),
    })).toEqual({
      sentence: "Ms. Rao couldn’t create an assignment.",
      note: "They didn’t have access to this class.",
    });
  });

  it("keeps unrecognized codes, actor types, and details out of the interface", () => {
    expect(describeActivity({
      actorKind: "system", actorName: "admin", action: "toString", outcome: "failed",
      detail: { reason: "constructor", debug: "sensitive" },
    })).toEqual({ sentence: "Hallpass couldn’t complete an action.", note: undefined });
  });
});
