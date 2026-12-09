// Owner: AI Engineer. The agent harness: intent classification, document extraction,
// transcription, policy Q&A and message generation. Calls OpenRouter (through Cloudflare AI Gateway
// when AI_GATEWAY_URL is set); Workers AI for toMarkdown, Whisper and embeddings. Model output is
// always schema-validated and returned as a proposal for code and people to decide on.
import type { Envelope } from "@hallpass/core";
import { fakeClient, ModelNotConfigured, openRouterClient, type ClientEnv, type ModelClient, type ModelRequest, type RunSink } from "./client";
import { classify, type Classification, type ClassifyContext } from "./classify";
import { extractDocument, toText, type DocKind, type Extraction, type SchoolContext, type WorkersAI } from "./extract";
import { parseRoster } from "./roster";
import { transcribe } from "./voice";
import { answerPolicy, indexDocument, type IndexResult, type PolicyAnswer, type VectorIndex } from "./qa";
import { generate, type Generated, type GenKind } from "./generate";
import { assignmentInsight, type Insight, type InsightCache, type InsightInput } from "./insights";
import { translateValues, type TranslateCache, type Translated } from "./translate";
import { draftTeachingAction, type TeachingDraft, type TeachingInput } from "./teaching";
import { parseBrief, type BriefParse, type BriefSchool, type BriefSource } from "./brief";
import { answerFromLibrary, type LibraryAnswer, type LibrarySection } from "./library";
import { draftQuestions, type DraftResult, type PaperSection, type QuestionType } from "./paper";
import { explainCoverPlan, explainTrace, parentDigest, type CoverPlanInput, type DigestInput, type DigestLanguage, type DigestLimits, type TraceEvent } from "./messages";

export * from "./client";
export * from "./strict-schema";
export * from "./classify";
export * from "./extract";
export * from "./roster";
export * from "./voice";
export * from "./qa";
export * from "./generate";
export * from "./messages";
export * from "./teacher-text";
export * from "./style";
export * from "./insights";
export * from "./translate";
export * from "./teaching";
export * from "./brief";
export * from "./library";
export * from "./paper";
export { PAPER } from "./prompts/paper";
export { LIBRARY } from "./prompts/library";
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
  indexDocument(doc: { schoolId: string; docId: string; kind: string; text: string }, meta: { correlationId: string }): Promise<IndexResult>;
  answerPolicy(question: string, meta: Meta & { schoolId: string }): Promise<PolicyAnswer>;
  generate(kind: GenKind, input: Record<string, unknown>, meta: Meta): Promise<Generated>;
  parentDigest(d: DigestInput, meta: Meta, limits: DigestLimits): Promise<Generated & { language: DigestLanguage }>;
  explainTrace(events: TraceEvent[], meta: Meta & { timezone?: string; deadlineMs?: number }): Promise<Generated>;
  explainCoverPlan(p: CoverPlanInput, meta: Meta): Promise<Generated>;
  // pass d1InsightCache(db) so unchanged evidence never calls the model again
  assignmentInsight(input: InsightInput, meta: { correlationId: string; cache?: InsightCache }): Promise<Insight>;
  // pass d1TranslateCache(db): a text translated once is never sent to the model again
  translateValues(texts: string[], lang: string, meta: { correlationId: string; schoolId?: string; cache?: TranslateCache; keep: string[] }): Promise<Translated[]>;
  // #81: a draft recap plan, reply to the group, or practice questions for one insight group. Drafts only.
  draftTeachingAction(input: TeachingInput, meta: { correlationId: string; schoolId?: string }): Promise<TeachingDraft>;
  // #66: a teacher's brief (file or pasted text) to reviewable fields; pass Backend's cached markdown when there is one
  parseBrief(input: { source: BriefSource; markdown?: string; school: BriefSchool }, meta: { correlationId: string; schoolId?: string; promptVersion?: string }): Promise<BriefParse>;
  // #80: answer a question from sections of published documents the asker may see, quoting them
  answerFromLibrary(q: { question: string; sections: LibrarySection[] }, meta: { correlationId: string; schoolId?: string }): Promise<LibraryAnswer>;
  // #82: draft test questions from sections the teacher picked; every question is checked against its source
  draftQuestions(input: { sections: PaperSection[]; mix: Partial<Record<QuestionType, number>>; marksEach?: Partial<Record<QuestionType, number>>; avoid?: string[] }, meta: { correlationId: string; schoolId?: string }): Promise<DraftResult>;
}

// Without an OpenRouter key every model task fails with no_model_key: classify() then routes with the
// keyword rules and always asks before acting; other tasks throw ModelNotConfigured (permanent, not retried).
export function offlineHandler(_req: ModelRequest): unknown {
  throw new ModelNotConfigured("no_model_key");
}

// capUsd overrides the cap for every school; otherwise the school's policy cap (read by d1RunSink), AI_DAILY_CAP_USD, or the default.
export function createHarness(env: HarnessEnv, opts: { sink?: RunSink; client?: ModelClient; capUsd?: number } = {}): Harness {
  const sink = opts.sink ?? (() => {});
  const client = opts.client ?? (env.OPENROUTER_API_KEY ? openRouterClient(env, sink, { capUsd: opts.capUsd }) : fakeClient(offlineHandler, sink));
  return {
    classify: (e, ctx) => classify(client, e, ctx),
    async classifyVoice(e, audio, ctx) {
      const { text } = await transcribe(env.AI, audio, { correlationId: e.correlationId, schoolId: e.schoolId, sink });
      const c = await classify(client, { ...e, kind: "text", text }, ctx);
      return { ...c, transcript: text };
    },
    async extract(file, kind, school, meta) {
      // A brief goes through the brief parser: date questions, evidence locations, scans and photos read verbatim.
      // Its result is a superset of this shape, so callers reading fields, ambiguities and injection see no change.
      if (kind === "brief") return parseBrief(client, env.AI, { source: { kind: "file", ...file }, school }, meta) as never;
      const text = await toText(env.AI, file, { ...meta, sink });
      const x = await extractDocument(client, { kind, text, school, ...meta });
      return { ...x, text };
    },
    parseRoster: (csv, knownClasses, meta) => parseRoster(csv, { client, knownClasses, ...meta }),
    indexDocument: (doc, meta) => indexDocument(env.AI, env.VECTORS, doc, { ...meta, sink }),
    answerPolicy: (question, meta) => answerPolicy(client, env.AI, env.VECTORS, { question, ...meta, sink }),
    generate: (kind, input, meta) => generate(client, kind, input, meta),
    parentDigest: (d, meta, limits) => parentDigest(client, d, meta, limits),
    explainTrace: (events, meta) => explainTrace(client, events, meta),
    explainCoverPlan: (p, meta) => explainCoverPlan(client, p, meta),
    assignmentInsight: (input, meta) => assignmentInsight(client, input, { ...meta, sink }),
    translateValues: (texts, lang, meta) => translateValues(client, texts, lang, { ...meta, sink }),
    draftTeachingAction: (input, meta) => draftTeachingAction(client, input, meta),
    parseBrief: (input, meta) => parseBrief(client, env.AI, input, meta),
    answerFromLibrary: (q, meta) => answerFromLibrary(client, q, meta),
    draftQuestions: (input, meta) => draftQuestions(client, input, meta),
  };
}

export { readRosterImage } from "./roster-image";
