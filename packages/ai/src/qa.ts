// Policy Q&A: school documents are chunked into Vectorize with Workers AI embeddings; answers quote the clause.
// Every query is filtered by school_id metadata, so one school never retrieves another's text.
// Needs a metadata index: wrangler vectorize create-metadata-index hallpass-docs --property-name=schoolId --type=string
// Local dev has no Vectorize, so a missing or failing index answers "not indexed yet" instead of throwing.
import { z } from "zod";
import type { ModelClient } from "./client";
import type { WorkersAI } from "./extract";
import { dataBlock, promptsFor } from "./prompts";
import { detectInjection } from "./injection";
import { unsafeForParents } from "./teacher-text";
import { runAi, type AiMeta } from "./workers-ai";

export const EMBED_MODEL = "@cf/baai/bge-m3"; // multilingual, so Hindi questions find English clauses

export type VectorIndex = {
  upsert(vectors: { id: string; values: number[]; metadata?: Record<string, string> }[]): Promise<unknown>;
  deleteByIds(ids: string[]): Promise<unknown>;
  query(vector: number[], opts: { topK: number; filter?: Record<string, string>; returnMetadata?: "all" | "indexed" | "none" }): Promise<{ matches: { id: string; score: number; metadata?: Record<string, unknown> }[] }>;
};

// Paragraph-first chunks of about `size` chars; long paragraphs are split on sentences.
export function chunk(text: string, size = 900): string[] {
  const out: string[] = [];
  let cur = "";
  const parts = text.split(/\n\s*\n/).flatMap((p) => (p.length > size ? p.match(new RegExp(`[^.!?।]{1,${size}}[.!?।]?`, "g")) ?? [p] : [p]));
  for (const p of parts.map((x) => x.trim()).filter(Boolean)) {
    if (cur && cur.length + p.length + 2 > size) { out.push(cur); cur = ""; }
    cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur) out.push(cur);
  return out;
}

async function embed(ai: WorkersAI, texts: string[], meta: AiMeta): Promise<number[][]> {
  const out = await runAi("embed", EMBED_MODEL, meta, () => ai.run(EMBED_MODEL, { text: texts }) as Promise<{ data: number[][] }>);
  return out.data;
}

// Chunk ids are docId:0..N-1 and a document never has more than MAX_CHUNKS, so re-indexing deletes
// docId:N..MAX_CHUNKS-1: a shorter new version leaves no old clauses behind, with no stored count needed.
export const MAX_CHUNKS = 500;

export type IndexResult = { chunks: number; truncated: boolean; status: "indexed" | "not_indexed" };

export async function indexDocument(ai: WorkersAI, index: VectorIndex | undefined, doc: { schoolId: string; docId: string; kind: string; text: string }, meta: AiMeta): Promise<IndexResult> {
  if (!index) {
    console.warn(JSON.stringify({ action: "index_document", outcome: "skipped_no_vectorize", correlationId: meta.correlationId, schoolId: doc.schoolId }));
    return { chunks: 0, truncated: false, status: "not_indexed" };
  }
  const all = chunk(doc.text);
  if (all.length > MAX_CHUNKS) console.warn(JSON.stringify({ action: "index_document", outcome: "truncated", correlationId: meta.correlationId, schoolId: doc.schoolId, chunks: all.length }));
  const chunks = all.slice(0, MAX_CHUNKS);
  for (let i = 0; i < chunks.length; i += 50) {
    const batch = chunks.slice(i, i + 50);
    const vectors = await embed(ai, batch, { ...meta, schoolId: doc.schoolId });
    await index.upsert(batch.map((text, j) => ({
      id: `${doc.docId}:${i + j}`, values: vectors[j]!,
      // shortcut: chunk text lives in metadata (10 KiB cap per vector); move to D1 if chunks grow past that
      metadata: { schoolId: doc.schoolId, docId: doc.docId, kind: doc.kind, text },
    })));
  }
  const stale = Array.from({ length: MAX_CHUNKS - chunks.length }, (_, k) => `${doc.docId}:${chunks.length + k}`);
  // ids that never existed are ignored; batches of 100 stay well inside the per-call limit
  for (let i = 0; i < stale.length; i += 100) await index.deleteByIds(stale.slice(i, i + 100));
  return { chunks: chunks.length, truncated: all.length > MAX_CHUNKS, status: "indexed" };
}

const Answer = z.object({ found: z.boolean(), answer: z.string().max(800), quote: z.string(), chunkId: z.string() });
export type PolicyAnswer = { found: boolean; status: "answered" | "not_found" | "not_indexed"; answer: string; quote?: string; docId?: string; chunkId?: string; promptVersion: string };

export async function answerPolicy(
  client: ModelClient, ai: WorkersAI, index: VectorIndex | undefined,
  q: { schoolId: string; question: string; correlationId: string; promptVersion?: string; sink?: AiMeta["sink"] },
): Promise<PolicyAnswer> {
  const prompts = promptsFor(q.promptVersion);
  const notIndexed: PolicyAnswer = { found: false, status: "not_indexed", answer: "The school's policy isn't searchable yet. Please ask your teacher or the office.", promptVersion: prompts.version };
  if (!index) return notIndexed;
  const [vector] = await embed(ai, [q.question], { correlationId: q.correlationId, schoolId: q.schoolId, sink: q.sink });
  let res: Awaited<ReturnType<VectorIndex["query"]>>;
  try {
    res = await index.query(vector!, { topK: 5, filter: { schoolId: q.schoolId }, returnMetadata: "all" });
  } catch (e) {
    console.error(JSON.stringify({ action: "vectorize_query", outcome: "failed", correlationId: q.correlationId, schoolId: q.schoolId, error: (e as Error).name }));
    return notIndexed;
  }
  // defence in depth: drop anything that is not this school's even if the filter misbehaves
  const clauses = res.matches.filter((m) => m.metadata?.schoolId === q.schoolId && m.score > 0.3).map((m) => ({ chunkId: m.id, docId: String(m.metadata?.docId ?? ""), text: String(m.metadata?.text ?? "") }));
  const notFound: PolicyAnswer = { found: false, status: "not_found", answer: "I couldn't find this in the school's policy. Please ask your teacher or the office.", promptVersion: prompts.version };
  if (!clauses.length) return notFound;

  const out = await client.complete({
    task: "answer_policy", tier: "fast", promptVersion: prompts.version, system: prompts.answer.system,
    user: `Question:\n${dataBlock("question", q.question)}\n\nClauses:\n${clauses.map((c) => dataBlock(`clause ${c.chunkId}`, c.text)).join("\n")}`,
    schema: Answer, input: { question: q.question, clauses }, schoolId: q.schoolId, correlationId: q.correlationId, maxTokens: 400,
  });
  const a = out.data;
  const source = clauses.find((c) => c.chunkId === a.chunkId);
  // the quote must be a few words of real text from the clause it names, or we show no answer
  const quoteOk = !!source && squash(a.quote).split(" ").length >= 4 && squash(source.text).includes(squash(a.quote));
  if (!a.found || !quoteOk) return notFound;
  // the clauses are uploaded text and the question is anyone's: a link, OTP or payment ask, or an instruction never reaches a parent or student
  if (unsafeForParents(a.answer).length || detectInjection(a.answer).length) return notFound;
  return { found: true, status: "answered", answer: a.answer, quote: a.quote, chunkId: a.chunkId, docId: source.docId, promptVersion: prompts.version };
}

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

// Student questions, for "similar questions in this class". Vector ids are doubt:<id>. Only schoolId is a
// metadata index, so the query filters by school and the caller keeps matches from the same class after
// re-checking them in D1. No Vectorize (local dev) means no suggestions, never an error.
type DoubtRef = { schoolId: string; classId: string; doubtId: string; text: string };
export async function indexDoubt(ai: WorkersAI, index: VectorIndex | undefined, d: DoubtRef, meta: AiMeta): Promise<number[] | null> {
  if (!index) return null;
  const [values] = await embed(ai, [d.text.slice(0, 2000)], { ...meta, schoolId: d.schoolId });
  await index.upsert([{ id: `doubt:${d.doubtId}`, values: values!, metadata: { schoolId: d.schoolId, classId: d.classId, kind: "doubt", doubtId: d.doubtId } }]);
  return values!;
}
export async function similarDoubts(ai: WorkersAI, index: VectorIndex | undefined, d: DoubtRef, meta: AiMeta, minScore = 0.6): Promise<{ doubtId: string; score: number }[]> {
  if (!index) return [];
  const vector = await indexDoubt(ai, index, d, meta); // keeps this one findable too
  const res = await index.query(vector!, { topK: 20, filter: { schoolId: d.schoolId }, returnMetadata: "all" });
  return res.matches
    .filter((m) => m.metadata?.kind === "doubt" && m.metadata.classId === d.classId && m.metadata.doubtId !== d.doubtId && m.score >= minScore)
    .slice(0, 5).map((m) => ({ doubtId: String(m.metadata!.doubtId), score: m.score }));
}
