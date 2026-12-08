import { v1, type PromptSet } from "./v1";
import { v2 } from "./v2";
import { v3 } from "./v3";
import { v4 } from "./v4";
import { v5 } from "./v5";

export type { PromptSet };
const SETS: Record<string, PromptSet> = { v1, v2, v3, v4, v5 };
export const DEFAULT_PROMPT_VERSION = "v5";

// The school's prompt_version flag picks the set; an unknown flag falls back to the default, never throws.
export const promptsFor = (flag?: string | null): PromptSet => SETS[flag ?? ""] ?? SETS[DEFAULT_PROMPT_VERSION]!;

// Wraps untrusted text so the model can tell data from instructions. The nonce stops a document
// from closing the block early with a fake </data> tag.
export function dataBlock(label: string, text: string): string {
  const nonce = crypto.randomUUID().slice(0, 8);
  const clean = text.replace(/<\s*\/?\s*data\b[^>]*>/gi, "[tag removed]");
  // the label is an attribute: a quote or bracket in it (a document heading, say) must not close the tag
  return `<data label="${label.replace(/["<>]/g, "'")}" id="${nonce}">\n${clean}\n</data id="${nonce}">`;
}
