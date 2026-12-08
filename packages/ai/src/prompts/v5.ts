// v5 = v4 with two rules the v4 eval showed the generator breaking (issue #32): it guessed a child's gender ("His")
// and added reassurance the facts don't give ("everything else is going fine"). Generator prompts only.
import { v4 } from "./v4";
import type { PromptSet } from "./v1";

const NO_ASSUMPTIONS = `Never guess anyone's gender: use the child's name or "your child" and the teacher's role, never he, she, his
or her (in Hindi, Kannada and Tamil use gender-neutral or respectful forms). Never reassure or judge: no "everything
else is fine", "nothing to worry about", "doing well" or "on track" unless the input says it.`;

export const v5: PromptSet = {
  ...v4,
  version: "v5",
  generate: { ...v4.generate, system: `${v4.generate.system}\n\n${NO_ASSUMPTIONS}` },
};
