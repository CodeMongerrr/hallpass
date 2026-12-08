import { describe, expect, it } from "vitest";
import { describeActivity, statusOf, workflowOf } from "./activity";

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

  it("names workflows and explicit statuses", () => {
    expect(workflowOf("reminder.deferred")).toBe("reminders");
    expect(workflowOf("document.upload")).toBe("briefs");
    expect(workflowOf("toString")).toBe("other");
    expect(statusOf({ action: "reminder.deferred", outcome: "skipped" }).label).toBe("Delayed");
    expect(statusOf({ action: "reminder.sweep", outcome: "skipped" }).label).toBe("No action needed");
    expect(statusOf({ action: "assignment.create", outcome: "ok" }).label).toBe("Waiting for review");
    expect(statusOf({ action: "assignment.create", outcome: "denied" }).label).toBe("Blocked");
  });
  it("tells a reminder's story and model fallbacks in plain words", () => {
    expect(describeActivity({ actorKind: "system", action: "reminder.decided", outcome: "skipped", detail: { decision: "pending_approval" } }).note).toBe("A message to the family is waiting for a teacher's approval.");
    expect(statusOf({ action: "reminder.decided", outcome: "ok", detail: { decision: "send", heldUntil: "2026-12-09T01:30:00Z" } }).label).toBe("Delayed");
    expect(describeActivity({ actorKind: "system", action: "reminder.suppressed", outcome: "skipped", detail: { reason: "assignment_closed" } }).note).toBe("The assignment closed before it went out.");
    expect(describeActivity({ actorKind: "system", action: "model.fallback", outcome: "ok", detail: { task: "translate", count: 2 } }).note).toBe("2 values stayed in English.");
    expect(statusOf({ action: "model.fallback", outcome: "failed" }).label).toBe("Failed");
  });
  it("tells the brief, sign-in and delivery steps in plain words", () => {
    expect(describeActivity({ actorKind: "user", actorName: "Ms. Rao", action: "auth.sign_in", outcome: "denied", detail: { reason: "wrong_password" } }))
      .toEqual({ sentence: "Ms. Rao couldn’t sign in.", note: "The password didn't match." });
    expect(describeActivity({ actorKind: "user", actorName: "Ms. Rao", action: "brief.read", outcome: "ok", detail: { recovered: true, questions: 2 } }).note)
      .toBe("It worked on a later try after the first read failed. 2 questions for the teacher before it can go out.");
    expect(statusOf({ action: "delivery.accepted", outcome: "ok" }).label).toBe("Sent");
    expect(statusOf({ action: "delivery.uncertain", outcome: "skipped" }).label).toBe("Not confirmed");
    expect(workflowOf("send_failure")).toBe("reminders");
    expect(workflowOf("auth.sign_in")).toBe("people");
  });
});
