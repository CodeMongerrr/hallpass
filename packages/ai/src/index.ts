// Owner: AI Engineer. The agent harness: intent classification, document extraction,
// transcription, policy Q&A and message generation. Calls OpenRouter (through Cloudflare AI Gateway
// when AI_GATEWAY_URL is set); Workers AI for toMarkdown, Whisper and embeddings. Model output is
// always schema-validated and returned as a proposal for code and people to decide on.
import type { Envelope } from "@hallpass/core";
import { fakeClient, ModelError, openRouterClient, type ClientEnv, type ModelClient, type ModelRequest, type RunSink } from "./client";
import { classify, type Classification, type ClassifyContext } from "./classify";
import { extractDocument, toText, type DocKind, type Extraction, type SchoolContext, type WorkersAI } from "./extract";
import { parseRoster } from "./roster";
import { transcribe } from "./voice";
import { answerPolicy, indexDocument, type PolicyAnswer, type VectorIndex } from "./qa";
import { generate, type Generated, type GenKind } from "./generate";

export * from "./client";
export * from "./classify";
export * from "./extract";
export * from "./roster";
export * from "./voice";
export * from "./qa";
export * from "./generate";
export * from "./injection";
export * from "./workers-ai";
export { ruleClassify } from "./rules";
export { promptsFor, dataBlock, DEFAULT_PROMPT_VERSION } from "./prompts";

export type HarnessEnv = ClientEnv & { AI: WorkersAI; VECTORS?: VectorIndex };
type Meta = { correlationId: string; schoolId?: string; promptVersion?: string };

export interface Harness {
  classify(e: Envelope, ctx: ClassifyContext): Promise<Classification>;
  classifyVoice(e: Envelope, audio: ArrayBuffer, ctx: ClassifyContext): Promise<Classification & { transcript: string }>;
  extract<K extends DocKind>(file: { name: string; mime: string; bytes: ArrayBuffer }, kind: K, school: SchoolContext, meta: Meta): Promise<Extraction<K> & { text: string }>;
  parseRoster(csv: string, knownClasses: string[], meta: Meta): ReturnType<typeof parseRoster>;
  indexDocument(doc: { schoolId: string; docId: string; kind: string; text: string }, meta: { correlationId: string }): Promise<number>;
  answerPolicy(question: string, meta: Meta & { schoolId: string }): Promise<PolicyAnswer>;
  generate(kind: GenKind, input: Record<string, unknown>, meta: Meta): Promise<Generated>;
}

// Without an OpenRouter key every model task fails with no_model_key: classify() then routes with the
// keyword rules and always asks before acting; other tasks surface the error to the caller.
export function offlineHandler(_req: ModelRequest): unknown {
  throw new ModelError("no_model_key", "client");
}

export function createHarness(env: HarnessEnv, opts: { sink?: RunSink; client?: ModelClient } = {}): Harness {
  const sink = opts.sink ?? (() => {});
  const client = opts.client ?? (env.OPENROUTER_API_KEY ? openRouterClient(env, sink) : fakeClient(offlineHandler, sink));
  const vectors = () => {
    if (!env.VECTORS) throw new Error("VECTORS binding missing");
    return env.VECTORS;
  };
  return {
    classify: (e, ctx) => classify(client, e, ctx),
    async classifyVoice(e, audio, ctx) {
      const { text } = await transcribe(env.AI, audio, { correlationId: e.correlationId, schoolId: e.schoolId, sink });
      const c = await classify(client, { ...e, kind: "text", text }, ctx);
      return { ...c, transcript: text };
    },
    async extract(file, kind, school, meta) {
      const text = await toText(env.AI, file, { ...meta, sink });
      const x = await extractDocument(client, { kind, text, school, ...meta });
      return { ...x, text };
    },
    parseRoster: (csv, knownClasses, meta) => parseRoster(csv, { client, knownClasses, ...meta }),
    indexDocument: (doc, meta) => indexDocument(env.AI, vectors(), doc, { ...meta, sink }),
    answerPolicy: (question, meta) => answerPolicy(client, env.AI, vectors(), { question, ...meta, sink }),
    generate: (kind, input, meta) => generate(client, kind, input, meta),
  };
}
