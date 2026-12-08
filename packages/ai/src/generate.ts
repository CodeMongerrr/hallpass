// Human-facing messages. The input is the only source of facts; a number in the output that is not in
// the input means the model made something up, so we retry once and then report it as ungrounded.
import type { ModelClient } from "./client";
import { dataBlock, promptsFor } from "./prompts";

export type GenKind = "morning_briefing" | "parent_digest" | "stuck_followup" | "why_summary" | "cover_plan";
export type Generated = { text: string; grounded: boolean; unsupported: string[]; promptVersion: string; model: string };

export async function generate(
  client: ModelClient, kind: GenKind, input: Record<string, unknown>,
  meta: { correlationId: string; schoolId?: string; promptVersion?: string },
): Promise<Generated> {
  const prompts = promptsFor(meta.promptVersion);
  const facts = JSON.stringify(input);
  let note = "";
  let last: Generated | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const out = await client.complete({
      task: `gen_${kind}`, tier: "fast", promptVersion: prompts.version,
      system: `${prompts.generate.system}\n\n${prompts.generate[kind]}`,
      user: `${note}Input:\n${dataBlock("input", facts)}`,
      input, schoolId: meta.schoolId, correlationId: meta.correlationId, maxTokens: 400,
    });
    const text = out.data.trim();
    const unsupported = unsupportedNumbers(text, facts);
    last = { text, grounded: unsupported.length === 0, unsupported, promptVersion: prompts.version, model: out.model };
    if (last.grounded) return last;
    note = `Your last draft used ${unsupported.join(", ")}, which is not in the input. Use only the input.\n\n`;
  }
  return last!;
}

// Numbers (counts, dates, times, marks) are the facts most often invented and the easiest to check.
// Put counts in the input: "3 students" is ungrounded unless a 3 is there. IDs are dropped first,
// otherwise the digits inside a UUID would vouch for any number.
export function unsupportedNumbers(text: string, facts: string): string[] {
  const noIds = JSON.stringify(JSON.parse(facts), (k, v) => (/^id$|Id$|_id$/.test(k) ? undefined : v));
  const have = new Set(nums(noIds).map((n) => String(Number(n))));
  return [...new Set(nums(text).filter((n) => !have.has(String(Number(n)))))];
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
