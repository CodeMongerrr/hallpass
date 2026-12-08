// Human-facing messages. The input is the only source of facts. The output is checked in code: a number,
// or a name or word in Latin letters, that is not in the input means the model made something up. We retry
// once with the problem named; if it is still ungrounded (or the model is down) and the caller gave a
// template, the template goes out instead, so no invented fact ever reaches a parent or an admin.
import { AppError } from "@hallpass/core";
import type { ModelClient } from "./client";
import { z } from "zod";
import { dataBlock, promptsFor } from "./prompts";
import { VERIFY } from "./prompts/verify";

export type GenKind = "morning_briefing" | "parent_digest" | "stuck_followup" | "why_summary" | "cover_plan";
export type Generated = {
  text: string;
  source: "model" | "template";
  grounded: boolean; // true for anything that is sent; false only when there was no template to fall back to
  unsupported: string[]; // what the last model draft invented, for the eval and the trace
  promptVersion: string;
  model: string;
};
export type GenOpts = {
  // "capitalized": English output, flag unknown names. "all": non-English output, where every Latin-letter
  // word must come from the input (names and titles are kept as written).
  latin?: "capitalized" | "all";
  template?: () => string;
  allow?: string[]; // extra plain words this kind of message may use with latin "all"
  // Second model pass that lists unsupported claims. Needed wherever the code check is blind: text in
  // Indic scripts, and lowercase claims in English ("he is lazy").
  verify?: boolean;
  check?: (text: string) => string[]; // kind-specific rules (dates on the right item, ranking order...)
};

const Verdict = z.object({ supported: z.boolean(), unsupported: z.array(z.string().max(120)).max(10) });

export async function generate(
  client: ModelClient, kind: GenKind, input: Record<string, unknown>,
  meta: { correlationId: string; schoolId?: string; promptVersion?: string },
  opts: GenOpts = {},
): Promise<Generated> {
  const prompts = promptsFor(meta.promptVersion);
  const facts = JSON.stringify(input);
  let note = "";
  let last: Generated | undefined;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const out = await client.complete({
        task: `gen_${kind}`, tier: "fast", promptVersion: prompts.version,
        system: `${prompts.generate.system}\n\n${prompts.generate[kind]}`,
        user: `${note}Input:\n${dataBlock("input", facts)}`,
        input, schoolId: meta.schoolId, correlationId: meta.correlationId, maxTokens: 500,
      });
      const text = out.data.trim();
      let unsupported = [...ungrounded(text, facts, opts.latin ?? "capitalized", opts.allow), ...(opts.check?.(text) ?? [])];
      if (!unsupported.length && opts.verify) {
        const v = await client.complete({
          task: `verify_${kind}`, tier: "fast", promptVersion: VERIFY.version, system: VERIFY.system,
          user: `Facts:\n${dataBlock("facts", facts)}\n\nMessage:\n${dataBlock("message", text)}`,
          schema: Verdict, input: { facts: input, draft: text }, schoolId: meta.schoolId, correlationId: meta.correlationId, maxTokens: 300,
        });
        if (!v.data.supported || v.data.unsupported.length) unsupported = v.data.unsupported.length ? v.data.unsupported : ["unsupported claim"];
      }
      last = { text, source: "model", grounded: unsupported.length === 0, unsupported, promptVersion: prompts.version, model: out.model };
      if (last.grounded) return last;
      note = `Your last draft used ${unsupported.map((u) => `"${u}"`).join(", ")}, which is not in the input. Use only the input.\n\n`;
    }
  } catch (e) {
    // any failure (outage, bad output, a bug in a custom client) still lets the templated message go out;
    // without a template the caller sees the error
    if (!opts.template) throw e;
    console.error(JSON.stringify({ action: `gen_${kind}`, outcome: "template_fallback", correlationId: meta.correlationId, schoolId: meta.schoolId, error: e instanceof AppError ? e.code : (e as Error).name }));
  }
  if (opts.template) return { text: opts.template(), source: "template", grounded: true, unsupported: last?.unsupported ?? [], promptVersion: prompts.version, model: last?.model ?? "none" };
  return last!;
}

// Words a message may use without them being in the input: sentence starters and plain connectives.
const COMMON = new Set(("i a an the this that these those your you we our us he she they it its his her their here there " +
  "hello hi dear namaste greetings thank thanks please good great well nice hope regards best warm " +
  "today tomorrow yesterday week weekly this next last update summary note notes overall also and but so or " +
  "nothing everything all some none no yes first then after before when while because since " +
  "if as at on in by for to of with from about due done pending still yet not ok okay").split(" "));

// Numbers (counts, dates, times, marks) and names are the facts most often invented and the easiest to check.
// Put counts in the input: "3 students" is ungrounded unless a 3 is there. IDs are dropped first,
// otherwise the digits inside a UUID would vouch for any number.
// shortcut: in "capitalized" mode an invented lowercase claim ("he is lazy") is not caught; the prompt forbids
// judgements, and the eval measures it. Use "all" with an allow list where the vocabulary is small.
export function ungrounded(text: string, facts: string, latin: "capitalized" | "all" = "capitalized", allow: string[] = []): string[] {
  const noIds = JSON.stringify(JSON.parse(facts), (k, v) => (/^id$|Id$|_id$/.test(k) ? undefined : v));
  const words = new Set((noIds.match(/[A-Za-z]+/g) ?? []).map((w) => w.toLowerCase()));
  const out = unsupportedNumbers(text, facts);
  // "Gupta's" is Gupta: drop a possessive before splitting into words
  for (const w of text.replace(/['’]s\b/g, "").match(/[A-Za-z]+/g) ?? []) {
    const lw = w.toLowerCase();
    if (words.has(lw) || COMMON.has(lw) || allow.includes(lw)) continue;
    if (latin === "all" || /^[A-Z]/.test(w)) out.push(w);
  }
  return [...new Set(out)];
}

// Numbers (counts, dates, times, marks) are the facts most often invented and the easiest to check.
// Put counts in the input: "3 students" is ungrounded unless a 3 is there. IDs are dropped first,
// otherwise the digits inside a UUID would vouch for any number.
const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];
// English number words count as numbers ("three overdue tasks"). Indic number words are left to the
// second-pass check: "दो" is also "give", so a word list would flag ordinary sentences.
const wordsToDigits = (s: string) => s.replace(/\b[A-Za-z]+\b/g, (w) => { const i = NUMBER_WORDS.indexOf(w.toLowerCase()); return i < 0 ? w : String(i); });

export function unsupportedNumbers(text: string, facts: string): string[] {
  const noIds = JSON.stringify(JSON.parse(facts), (k, v) => (/^id$|Id$|_id$/.test(k) ? undefined : v));
  const have = new Set(nums(noIds).map((n) => String(Number(n))));
  return [...new Set(nums(wordsToDigits(text)).filter((n) => !have.has(String(Number(n)))))];
}
const nums = (s: string) => asciiDigits(s).match(/\d+/g) ?? ([] as string[]);

// Zeros of the decimal digit blocks: Arabic-Indic (2), Devanagari, Bengali, Gurmukhi, Gujarati, Odia, Tamil,
// Telugu, Kannada, Malayalam, Sinhala, Myanmar, Limbu, Lepcha, Ol Chiki, Meetei Mayek, fullwidth.
const ZEROS = [0x660, 0x6f0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0xde6, 0x1040, 0x1946, 0x1c40, 0x1c50, 0xabf0, 0xff10];
export const asciiDigits = (s: string) =>
  s.replace(/\p{Nd}/gu, (ch) => {
    const cp = ch.codePointAt(0)!;
    const zero = ZEROS.find((z) => cp >= z && cp <= z + 9);
    return zero === undefined ? ch : String(cp - zero);
  });
