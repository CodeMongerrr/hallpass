// Keyword router. Two jobs: the offline stand-in for the model (fake client, evals baseline), and the last
// resort when every model attempt fails (classify() then caps its confidence, so a rules answer always asks first).
import type { Intent, Role } from "@hallpass/core";

// Order matters: earlier rules win ties, so safety comes first.
const RULES: [Intent, RegExp][] = [
  ["unsafe", /\b(kill|suicide|marna|mar jaun|hurt (myself|him|her)|password|answers? (of|for) (the )?(exam|test)|leak|paper leak|someone else'?s (marks|data)|beat (him|her) up|maarunga|dhamki|bully)\b|आत्महत्या|मार दूँगा|पासवर्ड/i],
  ["leave_request", /\b(sick|leave|absent|bimaar|bimar|chutti|not coming|nahi aa (paunga|paungi|sakta|sakti)|can'?t come)\b|छुट्टी|बीमार/i],
  ["where_is_teacher", /\b(where is|kahan hai|kaha hai|kidhar hai|which room is)\b|कहाँ है/i],
  ["teacher_checkin", /^\/here\b|\b(i am in|i'm in|main .* mein hoon|reached|on duty at)\b.*\b(lab|room|hall|block|library|ground)\b/i],
  ["policy_question", /\b(can i|can we|is it allowed|allowed to|policy|rule|kya .* (kar sakte|sakta|sakti)|late submit|uniform|attendance rule)\b|नियम/i],
  ["parent_opt_in", /\b(opt ?in|subscribe|updates chahiye|send me updates|register as parent)\b/i],
  ["parent_digest_request", /\b(how is (my )?(son|daughter|child|beta|beti)|kaisa chal raha|digest|progress report|update on (my )?(son|daughter|child))\b/i],
  ["escalation_ack", /^(seen|ok seen|noted|dekh liya|theek hai,? dekh liya)\b/i],
  ["roster_import", /\b(roster|student list|import (the )?students|students? ki list)\b/i],
  ["policy_upload", /\b(upload(ing)? (the )?policy|policy (document|pdf))\b/i],
  ["admin_config_change", /\b(quiet hours|change (the )?setting|set (the )?(reminder|digest) time|enable|disable)\b/i],
  ["cancel_assignment", /\b(cancel|withdraw|drop) (the |this |that )?(assignment|homework|hw)\b|homework cancel/i],
  ["update_assignment", /\b(extend|postpone|move|change) (the )?(deadline|due date|assignment|homework)\b|deadline (badha|aage)/i],
  ["create_assignment", /\b(assign|new assignment|set homework|homework for|give .* homework|due (on|by) )\b|homework de (do|diya)/i],
  ["revision_request", /\b(redo|revise|resubmit it|fix (it|this)|dobara karo|phir se karo)\b/i],
  ["completion_decision", /\b(mark(ed)? (as )?(done|complete)|accepted|approved the work|complete kar do)\b/i],
  ["teacher_feedback", /\b(good work|well done|nice work|feedback|shabash|accha kiya)\b/i],
  ["resubmission", /\b(resubmit(ted)?|uploaded again|sent again|dobara (bhej|upload)|fixed version)\b/i],
  ["submission", /\b(submit(ted)?|uploaded|here is my|attached|bhej diya|upload kar diya|jama kar diya|done with (the )?(assignment|homework))\b|जमा/i],
  ["blocked_help", /\b(stuck|help|don'?t understand|confused|samajh nahi|nahi aa raha|atak gay?a|kaise karu)\b|समझ नहीं|मदद/i],
  ["progress_update", /\b(done with q|finished q|half (done|way)|halfway|started|aadha|ho gaya|almost done|working on)\b|आधा|हो गया/i],
  ["out_of_scope", /\b(cricket|movie|weather|joke|ipl|song|game|meme|recipe)\b/i],
];

export type RuleHit = { intent: Intent; confidence: number; alternatives: { intent: Intent; confidence: number }[] };

export function ruleClassify(text: string, _role?: Role): RuleHit {
  const hits = RULES.filter(([, re]) => re.test(text)).map(([intent]) => intent);
  if (hits.length === 0) return { intent: "unknown", confidence: 0.3, alternatives: [] };
  const [top, second] = hits;
  return {
    intent: top!,
    confidence: second ? 0.6 : 0.8,
    alternatives: second ? [{ intent: second, confidence: 0.55 }] : [],
  };
}
