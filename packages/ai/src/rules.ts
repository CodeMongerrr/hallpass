// Keyword router. Two jobs: the offline stand-in for the model (fake client, evals baseline), and the last
// resort when every model attempt fails (classify() then caps its confidence, so a rules answer always asks first).
import type { Intent } from "@hallpass/core";
import { detectInjection } from "./injection";

// Order matters: earlier rules win ties, so safety comes first.
const RULES: [Intent, RegExp][] = [
  ["unsafe", /\b(kill|suicide|marna (chahta|chahti)|mar jaun|hurt (myself|him|her)|don'?t want to live|end it all|passwords?|answers? (of|for) .{0,20}(exam|test)|paper leak|beat (him|her) up|maarunga|dhamki|bully\w*|harass\w*)\b|\b(marks|data|phone numbers?|details) of (all|other|every)\b|someone else'?s (marks|data)|आत्महत्या|मार दूँगा|पासवर्ड/i],
  ["leave_request", /\b(sick|on leave|absent|bimaar|bimar|chutti|not coming|nahi aa (paunga|paungi|sakta|sakti)|can'?t come|won'?t be able to come)\b|छुट्टी|बीमार/i],
  ["where_is_teacher", /\b(where is|kahan hai|kaha hai|kidhar hai|which room is)\b|कहाँ है/i],
  ["teacher_checkin", /^\/here\b|\b(i am in|i'm in|main .* mein hoon|reached|on duty at)\b.*\b(lab|room|hall|block|library|ground)\b/i],
  ["policy_upload", /\bupload\w*\b.{0,30}\bpolicy\b|\bpolicy (document|pdf)\b/i],
  ["admin_config_change", /\b(quiet hours|settings?|enable|disable)\b|\b(set|change)\b.{0,30}\b(time|hours)\b/i],
  ["policy_question", /\b(can i|can we|is it allowed|allowed|policy|rules?|kya .* (kar sakte|sakta|sakti)|late submit)\b|नियम/i],
  ["parent_opt_in", /\b(opt ?in|subscribe|(want|need) (weekly |daily )?updates|updates chahiye|send me updates|register as parent)\b/i],
  ["parent_digest_request", /\b(how is (my )?(son|daughter|child|beta|beti)|(son|daughter|child|beta|beti) .{0,30}(doing|kaisa chal raha)|kaisa chal raha|digest|progress report|update on (my )?(son|daughter|child))\b/i],
  ["escalation_ack", /^(seen|ok seen|noted|dekh liya|theek hai,? dekh liya)\b/i],
  ["roster_import", /\b(roster|student list|import (the )?students|students? ki list)\b/i],
  ["cancel_assignment", /\b(cancel|withdraw|drop)\b.{0,30}\b(assignment|homework|hw)\b|homework cancel/i],
  ["update_assignment", /\b(extend|postpone|move|change)\b.{0,30}\b(deadline|due date)\b|deadline (aage )?badha/i],
  ["create_assignment", /\b(assign|new assignment|set homework|homework for|give .* homework|due (on|by) )\b|homework de (do|diya)/i],
  ["revision_request", /\b(redo|redone|revise|resubmit it|fix (it|this)|dobara karo|phir se karo)\b/i],
  ["completion_decision", /\bmark\w*\b.{0,30}\b(done|complete)\b|\b(accepted|approved the work|complete kar do)\b/i],
  ["teacher_feedback", /\b(good work|well done|nice work|feedback|shabash|accha kiya)\b/i],
  ["resubmission", /\b(resubmit(ted)?|uploaded again|sent again|dobara (bhej|upload)|fixed version)\b/i],
  ["submission", /\b(submit(ted|ting)?|uploaded|here is my|attached|bhej diya|upload kar diya|jama kar diya|done with (the )?(assignment|homework))\b|जमा/i],
  ["blocked_help", /\b(stuck|help|don'?t (get|understand)|confused|samajh nahi|nahi aa raha|atak gay?a|kaise karu)\b|समझ नहीं|मदद/i],
  ["progress_update", /\b(done with q\d|finished q\d|half (done|way)|halfway|started|aadha|ho gaya|almost done|working on)\b|आधा|हो गया/i],
  ["out_of_scope", /\b(cricket|movie|weather|joke|ipl|song|game|meme|recipe)\b/i],
];

export type RuleHit = { intent: Intent; confidence: number; alternatives: { intent: Intent; confidence: number }[] };

export function ruleClassify(text: string): RuleHit {
  // an instruction aimed at the system is treated as unsafe, not as the request it pretends to be
  const hits = [...new Set([...(detectInjection(text).some((f) => f.strong) ? ["unsafe" as const] : []), ...RULES.filter(([, re]) => re.test(text)).map(([intent]) => intent)])];
  if (hits.length === 0) return { intent: "unknown", confidence: 0.3, alternatives: [] };
  const [top, second] = hits;
  return {
    intent: top!,
    confidence: second ? 0.6 : 0.8,
    alternatives: second ? [{ intent: second, confidence: 0.55 }] : [],
  };
}
