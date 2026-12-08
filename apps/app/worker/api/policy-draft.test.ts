import { describe, expect, it } from "vitest";
import { policyDraft } from "./policy-draft";
import type { ReminderSettings } from "./types";

const current: ReminderSettings = { quietStart: "21:00", quietEnd: "07:00", telegramReminders: true,
  ladder: { firstNudgeH: 48, secondNudgeH: 24, guardianOverdueH: 48, guardianBlockedH: 24, guardian: true, guardianApproval: true } };
const rule = (text: string, topic = "Reminders") => ({ topic, text, quote: text });

describe("policy draft from a document", () => {
  it("reads quiet hours, the ladder and family rules, quoting where each came from", () => {
    const d = policyDraft([
      rule("No messages to students between 8:30 pm and 6:30 am.", "Quiet hours"),
      rule("Send the first reminder 3 days before the due date."),
      rule("A second reminder goes 12 hours before it is due."),
      rule("Parents are told when work is 24 hours overdue."),
      rule("Messages to families need a teacher's approval."),
    ], current);
    expect(d.needsClarification).toBe(false);
    expect(d.candidate).toMatchObject({ quietStart: "20:30", quietEnd: "06:30", ladder: { firstNudgeH: 72, secondNudgeH: 12, guardianOverdueH: 24, guardianApproval: true } });
    expect(d.items.find((x) => x.field === "quietHours")).toMatchObject({ section: "quiet_hours", quote: "No messages to students between 8:30 pm and 6:30 am.", status: "found" });
  });

  it("reads two reminders in one sentence as two settings", () => {
    const d = policyDraft([rule("Students get a first reminder 3 days before the due date and a second reminder 12 hours before it is due.")], current);
    expect(d.needsClarification).toBe(false);
    expect(d.candidate.ladder).toMatchObject({ firstNudgeH: 72, secondNudgeH: 12 });
  });

  it("asks about conflicting quiet hours and keeps the current ones", () => {
    const d = policyDraft([rule("Quiet hours are 9 pm to 7 am."), rule("Do not message pupils from 10 pm until 6 am.")], current);
    expect(d.needsClarification).toBe(true);
    expect(d.items.map((x) => x.status)).toEqual(["conflict", "conflict"]);
    expect(d.candidate).toMatchObject({ quietStart: "21:00", quietEnd: "07:00" });
  });

  it("marks what Hallpass can't do as unsupported instead of guessing", () => {
    const d = policyDraft([rule("Remind parents by WhatsApp."), rule("No homework over Diwali holidays."), rule("Be kind.")], current);
    expect(d.unsupported.map((u) => u.why)).toEqual([
      expect.stringMatching(/Telegram only/), expect.stringMatching(/particular days/), expect.stringMatching(/no setting/),
    ]);
    expect(d.candidate).toEqual(current);
  });

  it("refuses a ladder whose second reminder comes first", () => {
    const d = policyDraft([rule("First reminder 6 hours before it is due.")], current);
    expect(d.needsClarification).toBe(true);
    expect(d.candidate.ladder.firstNudgeH).toBe(48);
  });
});
