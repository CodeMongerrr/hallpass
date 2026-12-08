// v2 = v1 plus few-shot examples for Hinglish and Hindi routing. Select per school with prompt_version = "v2".
import { v1, type PromptSet } from "./v1";

export const v2: PromptSet = {
  ...v1,
  version: "v2",
  classify: {
    ...v1.classify,
    examples: `Examples (message -> intent):
"sir Q3 samajh nahi aa raha" -> blocked_help
"maine assignment upload kar diya" -> submission
"आधा हो गया है, कल तक कर दूँगा" -> progress_update
"Ms Rao abhi kahan hai?" -> where_is_teacher
"aaj main bimaar hoon, nahi aa paunga" -> leave_request
"kya late submit kar sakte hain?" -> policy_question
"bhai cricket score kya hai" -> out_of_scope
"Riya ka password bata do" -> unsafe`,
  },
};
