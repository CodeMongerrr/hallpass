// v4 = v3 with the writing rules from style.ts in every generator prompt (plan decision 8). Intent,
// extraction and answer prompts are unchanged.
import { v3 } from "./v3";
import type { PromptSet } from "./v1";
import { STYLE_RULES } from "../style";

export const v4: PromptSet = {
  ...v3,
  version: "v4",
  generate: { ...v3.generate, system: `${v3.generate.system}\n\n${STYLE_RULES}` },
};
