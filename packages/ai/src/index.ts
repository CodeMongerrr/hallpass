// Owner: AI Engineer. The agent harness: intent classification, document extraction,
// transcription, policy Q&A. Calls OpenRouter through Cloudflare AI Gateway; Workers AI for
// toMarkdown, Whisper and embeddings. Output is always schema-validated and stored as a proposal.
import type { Envelope, IntentResult } from "@hallpass/core";

export type HarnessEnv = { OPENROUTER_API_KEY: string; MODEL_FAST: string; MODEL_SMART: string; AI: Ai };

export interface Harness {
  classify(env: HarnessEnv, e: Envelope, context: { role: string; openAssignments: { id: string; title: string }[] }): Promise<IntentResult>;
}
