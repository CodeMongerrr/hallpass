// #71: a school policy document -> reminder settings, by plain rules over the rules the extractor found. The model only
// finds and quotes rules; every value here comes from a pattern in the quoted text, so a document can't set anything the
// patterns don't recognise. Anything else is listed as unsupported and left to the admin.
import type { ReminderSettings } from "./types";

export type PolicySection = "quiet_hours" | "escalation" | "channels" | "approvals";
export type DraftField = "quietHours" | "firstNudgeH" | "secondNudgeH" | "guardianOverdueH" | "guardianBlockedH" | "guardian" | "guardianApproval" | "telegramReminders";
export type DraftItem = { section: PolicySection; field: DraftField; value: string | number | boolean; quote: string; status: "found" | "conflict" };
export type PolicyDraft = {
  candidate: ReminderSettings; // the current settings with every unambiguous finding applied
  items: DraftItem[];
  unsupported: { quote: string; why: string }[];
  needsClarification: boolean; // a conflict: the candidate keeps the current value for that field
};
type Rule = { topic: string; text: string; quote: string };

const SECTION: Record<DraftField, PolicySection> = {
  quietHours: "quiet_hours", firstNudgeH: "escalation", secondNudgeH: "escalation", guardianOverdueH: "escalation", guardianBlockedH: "escalation",
  guardian: "channels", telegramReminders: "channels", guardianApproval: "approvals",
};

// "9 pm", "21:00", "9:30pm", "7 am" -> "HH:MM"
function clock(h: string, m: string | undefined, ap: string | undefined): string | null {
  let hh = Number(h);
  const mm = Number(m ?? 0);
  if (ap) { if (hh < 1 || hh > 12) return null; hh = (hh % 12) + (ap.toLowerCase() === "pm" ? 12 : 0); }
  if (hh > 23 || mm > 59) return null;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}
const T = String.raw`(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?`;
const RANGE = new RegExp(`${T}\\s*(?:to|until|till|and|-|–|—)\\s*${T}`, "i");
const hoursIn = (s: string) => {
  const m = s.match(/(\d{1,3})\s*(hours?|hrs?|days?)/i);
  if (!m) return null;
  const n = Number(m[1]) * (/^d/i.test(m[2]!) ? 24 : 1);
  return n >= 1 && n <= 720 ? n : null;
};

function read(rule: Rule): { field: DraftField; value: string | number | boolean }[] | { why: string } {
  const s = `${rule.topic} ${rule.text}`.toLowerCase();
  const out: { field: DraftField; value: string | number | boolean }[] = [];
  const family = /parent|guardian|famil/.test(s);
  if (/quiet|no (?:messages|reminders|contact)|do not (?:send|message|contact)|night/.test(s) && RANGE.test(rule.text)) {
    const m = rule.text.match(RANGE)!;
    const start = clock(m[1]!, m[2], m[3]?.replace(/\./g, "")), end = clock(m[4]!, m[5], m[6]?.replace(/\./g, ""));
    if (start && end && start !== end) out.push({ field: "quietHours", value: `${start}-${end}` });
  }
  if (/whatsapp|sms|text message|e-?mail|phone call/.test(s)) return { why: "Hallpass sends reminders on Telegram only. Handle other channels outside Hallpass." };
  // One clause, one number: "a first reminder 3 days before ... and a second reminder 12 hours before" is two settings.
  for (const part of rule.text.split(/[,;]|\band\b|\.\s/i)) {
    const h = hoursIn(part);
    if (h === null) continue;
    const c = part.toLowerCase();
    const fam = /parent|guardian|famil/.test(c) || (family && !/student|pupil|learner/.test(c));
    if (fam && /stuck|blocked|help/.test(c)) out.push({ field: "guardianBlockedH", value: h });
    else if (fam && /overdue|late|missed|not (?:handed|submitted)/.test(c)) out.push({ field: "guardianOverdueH", value: h });
    else if (/second|final|again/.test(c) && /before|due/.test(c)) out.push({ field: "secondNudgeH", value: h });
    else if (/first|remind/.test(c) && /before|due/.test(c)) out.push({ field: "firstNudgeH", value: h });
  }
  if (family && /(?:do not|don't|never|no) (?:contact|message|notify|escalate to)/.test(s)) out.push({ field: "guardian", value: false });
  if (family && /approv/.test(s)) out.push({ field: "guardianApproval", value: !/without (?:teacher )?approv|no approv/.test(s) });
  if (/(?:no|stop|pause|turn off)[^.]{0,20}reminders/.test(s) && !/quiet|night|weekend/.test(s)) out.push({ field: "telegramReminders", value: false });
  if (!out.length) return { why: /weekend|holiday|exam|sunday|saturday/.test(s)
    ? "Hallpass can't pause reminders for particular days yet. Handle this by hand."
    : "Hallpass has no setting for this rule. Handle it by hand." };
  return out;
}

export function policyDraft(rules: Rule[], current: ReminderSettings): PolicyDraft {
  const found: DraftItem[] = [], unsupported: PolicyDraft["unsupported"] = [];
  for (const rule of rules) {
    const r = read(rule);
    if ("why" in r) { unsupported.push({ quote: rule.quote || rule.text, why: r.why }); continue; }
    for (const x of r) found.push({ section: SECTION[x.field], field: x.field, value: x.value, quote: rule.quote || rule.text, status: "found" });
  }
  // Two different values for one setting: ask, and keep the current value.
  const byField = new Map<DraftField, DraftItem[]>();
  for (const x of found) byField.set(x.field, [...(byField.get(x.field) ?? []), x]);
  for (const list of byField.values()) if (new Set(list.map((x) => String(x.value))).size > 1) for (const x of list) x.status = "conflict";
  const c: ReminderSettings = { ...current, ladder: { ...current.ladder } };
  for (const [field, list] of byField) {
    if (list[0]!.status === "conflict") continue;
    const v = list[0]!.value;
    if (field === "quietHours") [c.quietStart, c.quietEnd] = String(v).split("-") as [string, string];
    else if (field === "telegramReminders") c.telegramReminders = v as boolean;
    else (c.ladder as Record<string, unknown>)[field] = v;
  }
  // A ladder that can't run (second reminder not after the first) is a question, not a draft.
  const ladderOk = c.ladder.firstNudgeH > c.ladder.secondNudgeH;
  if (!ladderOk) for (const x of found) if (x.field === "firstNudgeH" || x.field === "secondNudgeH") x.status = "conflict";
  const candidate = ladderOk ? c : { ...c, ladder: { ...c.ladder, firstNudgeH: current.ladder.firstNudgeH, secondNudgeH: current.ladder.secondNudgeH } };
  return { candidate, items: found, unsupported, needsClarification: found.some((x) => x.status === "conflict") };
}
