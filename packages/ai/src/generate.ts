// Human-facing messages. The input is the only source of facts. The output is checked in code: a number,
// or a name or word in Latin letters, that is not in the input means the model made something up. We retry
// once with the problem named; if it is still ungrounded (or the model is down) and the caller gave a
// template, the template goes out instead, so no invented fact ever reaches a parent or an admin.
import { AppError } from "@hallpass/core";
import type { ModelClient } from "./client";
import { z } from "zod";
import { dataBlock, promptsFor } from "./prompts";
import { VERIFY } from "./prompts/verify";
import { style } from "./style";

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
  // Second model pass that lists unsupported claims. Needed wherever the code check is blind: text in
  // Indic scripts, and lowercase claims in English ("he is lazy").
  verify?: boolean;
  check?: (text: string) => string[]; // kind-specific rules (dates on the right item, ranking order...)
  deadlineMs?: number; // whole generate-and-check budget; past it the template goes out
};

// a long finding is still a finding: cut it instead of failing the check on its length
const Verdict = z.object({ supported: z.boolean(), unsupported: z.array(z.string().transform((x) => x.slice(0, 200))).max(10) });

export async function generate(
  client: ModelClient, kind: GenKind, input: Record<string, unknown>,
  meta: { correlationId: string; schoolId?: string; promptVersion?: string },
  opts: GenOpts = {},
): Promise<Generated> {
  const prompts = promptsFor(meta.promptVersion);
  const facts = JSON.stringify(input);
  let note = "";
  let last: Generated | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadline = opts.deadlineMs ? new Promise<never>((_, rej) => { timer = setTimeout(() => { timedOut = true; rej(new Error("deadline")); }, opts.deadlineMs); }) : undefined;
  // after the deadline no new model call starts; one already in flight finishes and is discarded
  const stopIfLate = () => { if (timedOut) throw new Error("deadline"); };
  const attempts = async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      stopIfLate();
      const out = await client.complete({
        task: `gen_${kind}`, tier: "fast", promptVersion: prompts.version,
        system: `${prompts.generate.system}\n\n${prompts.generate[kind]}`,
        user: `${note}Input:\n${dataBlock("input", facts)}`,
        input, schoolId: meta.schoolId, correlationId: meta.correlationId, maxTokens: 500,
      });
      const text = out.data.trim();
      // an empty draft "adds" nothing, so it must fail here rather than pass the checks
      let unsupported = text ? [...ungrounded(text, facts, opts.latin ?? "capitalized"), ...assumptions(text, facts), ...(opts.check?.(text) ?? [])] : ["empty draft"];
      if (!unsupported.length && opts.verify) {
        stopIfLate();
        const v = await client.complete({
          task: `verify_${kind}`, tier: "fast", promptVersion: VERIFY.version, system: VERIFY.system,
          user: `Facts:\n${dataBlock("facts", facts)}\n\nMessage:\n${dataBlock("message", text)}`,
          schema: Verdict, input: { facts: input, draft: text }, schoolId: meta.schoolId, correlationId: meta.correlationId, maxTokens: 300,
        });
        if (!v.data.supported || v.data.unsupported.length) unsupported = v.data.unsupported.length ? v.data.unsupported : ["unsupported claim"];
      }
      last = { text, source: "model", grounded: unsupported.length === 0, unsupported, promptVersion: prompts.version, model: out.model };
      // checked text only: the style pass keeps every name, number and reference, or leaves the text as it was
      if (last.grounded) return { ...last, text: style(text).text };
      note = `Your last draft used ${unsupported.map((u) => `"${u}"`).join(", ")}, which is not in the input. Use only the input.\n\n`;
    }
    return undefined;
  };
  try {
    const run = attempts();
    run.catch(() => {}); // if the deadline wins, a later failure of the abandoned attempt is expected
    const ok = await (deadline ? Promise.race([run, deadline]) : run);
    if (ok) return ok;
  } catch (e) {
    // any failure (outage, bad output, a bug in a custom client) still lets the templated message go out;
    // without a template the caller sees the error
    if (!opts.template) throw e;
    console.error(JSON.stringify({ action: `gen_${kind}`, outcome: "template_fallback", correlationId: meta.correlationId, schoolId: meta.schoolId, error: e instanceof AppError ? e.code : (e as Error).message === "deadline" ? "deadline" : (e as Error).name }));
  } finally {
    clearTimeout(timer);
  }
  if (opts.template) return { text: opts.template(), source: "template", grounded: true, unsupported: last?.unsupported ?? [], promptVersion: prompts.version, model: last?.model ?? "none" };
  return last!;
}

// Gender and reassurance the facts never give (issue #32). A word passes only if the facts contain it, e.g. a
// teacher's note that says "she". Hindi marks gender mostly through verb endings, which a word list can't check:
// the v5 prompt and the second-pass check cover that.
const GENDERED = /\b(he|him|his|himself|she|her|hers|herself|son|daughter|boy|girl)\b|(?<![\p{L}\p{M}])(?:ಅವನು|ಅವನ|ಅವನಿಗೆ|ಅವನನ್ನು|ಅವಳು|ಅವಳ|ಅವಳಿಗೆ|ಅವಳನ್ನು|அவன்|அவனுக்கு|அவனை|அவனது|அவள்|அவளுக்கு|அவளை|அவளது|बेटा|बेटी|लड़का|लड़की)(?![\p{L}\p{M}])/giu;
const REASSURANCE = /\b(?:everything(?: else)? (?:is |are )?(?:going |looks? )?(?:fine|well|good|great|ok(?:ay)?)|all (?:is )?(?:good|well|fine)|nothing (?:else )?to worry|no need to worry|(?:is|are) doing (?:well|great|fine|good)|on track|keep it up)\b|सब(?: कुछ)? ठीक|चिंता (?:की|करने की) (?:कोई )?(?:बात|ज़रूरत|जरूरत) नहीं|अच्छा कर रह|ಎಲ್ಲವೂ ಚೆನ್ನಾಗಿ|ಚಿಂತಿಸಬೇಕಿಲ್ಲ|எல்லாம் நன்றாக|கவலைப்பட வேண்டாம்/giu;
export function assumptions(text: string, facts: string): string[] {
  // whole words only: "he" must not count as given just because the facts contain "the"
  const given = ` ${(facts.toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? []).join(" ")} `;
  const found = [...(text.match(GENDERED) ?? []), ...(text.match(REASSURANCE) ?? [])].map((w) => w.toLowerCase());
  return [...new Set(found.filter((w) => !given.includes(` ${(w.match(/[\p{L}\p{M}]+/gu) ?? []).join(" ")} `)))];
}

// Words a message may use without them being in the input: sentence starters and plain connectives.
const COMMON = new Set(("i a an the this that these those your you we our us he she they it its his her their here there " +
  "hello hi dear namaste greetings thank thanks please good great well nice hope regards best warm " +
  "week weekly this next last update summary note notes overall also and but so or " +
  "nothing everything all some none no yes first then after before when while because since " +
  "if as at on in by for to of with from about due done pending still yet not ok okay " +
  "teacher teachers school parent parents child student class subject list " +
  "let lets have has had just only both each every any other more most less one ones what which who how " +
  "finally first second next later earlier afterwards then am pm step steps between during until from to").split(" "));

// Numbers (counts, dates, times, marks) and names are the facts most often invented and the easiest to check.
// Put counts in the input: "3 students" is ungrounded unless a 3 is there. IDs are dropped first,
// otherwise the digits inside a UUID would vouch for any number.
// shortcut: in "capitalized" mode an invented lowercase claim ("he is lazy") is not caught; the prompt forbids
// judgements, and the second-pass check (verify) covers it.
export function ungrounded(text: string, facts: string, latin: "capitalized" | "all" = "capitalized"): string[] {
  const noIds = JSON.stringify(JSON.parse(facts), (k, v) => (/^id$|Id$|_id$/.test(k) ? undefined : v));
  const words = new Set((noIds.match(/[A-Za-z]+/g) ?? []).map((w) => w.toLowerCase()));
  const out = unsupportedNumbers(text, facts);
  // "Gupta's" is Gupta: drop a possessive before splitting into words
  for (const w of text.replace(/['’]s\b/g, "").match(/[A-Za-z]+/g) ?? []) {
    const lw = w.toLowerCase();
    if (words.has(lw) || COMMON.has(lw)) continue;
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
