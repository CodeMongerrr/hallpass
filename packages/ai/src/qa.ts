// Policy Q&A: school documents are chunked into Vectorize with Workers AI embeddings; answers quote the clause.
// Every query is filtered by school_id metadata, so one school never retrieves another's text.
// Needs a metadata index: wrangler vectorize create-metadata-index hallpass-docs --property-name=schoolId --type=string
import { z } from "zod";
import type { ModelClient } from "./client";
import type { WorkersAI } from "./extract";
import { dataBlock, promptsFor } from "./prompts";

export const EMBED_MODEL = "@cf/baai/bge-m3"; // multilingual, so Hindi questions find English clauses

export type VectorIndex = {
  upsert(vectors: { id: string; values: number[]; metadata?: Record<string, string> }[]): Promise<unknown>;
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

async function embed(ai: WorkersAI, texts: string[]): Promise<number[][]> {
  const out = (await ai.run(EMBED_MODEL, { text: texts })) as { data: number[][] };
  return out.data;
}

export async function indexDocument(ai: WorkersAI, index: VectorIndex, doc: { schoolId: string; docId: string; kind: string; text: string }): Promise<number> {
  const chunks = chunk(doc.text);
  for (let i = 0; i < chunks.length; i += 50) {
    const batch = chunks.slice(i, i + 50);
    const vectors = await embed(ai, batch);
    await index.upsert(batch.map((text, j) => ({
      id: `${doc.docId}:${i + j}`, values: vectors[j]!,
      // shortcut: chunk text lives in metadata (10 KiB cap per vector); move to D1 if chunks grow past that
      metadata: { schoolId: doc.schoolId, docId: doc.docId, kind: doc.kind, text },
    })));
  }
  return chunks.length;
}

const Answer = z.object({ found: z.boolean(), answer: z.string().max(800), quote: z.string(), chunkId: z.string() });
export type PolicyAnswer = { found: boolean; answer: string; quote?: string; docId?: string; chunkId?: string; promptVersion: string };

export async function answerPolicy(
  client: ModelClient, ai: WorkersAI, index: VectorIndex,
  q: { schoolId: string; question: string; correlationId: string; promptVersion?: string },
): Promise<PolicyAnswer> {
  const prompts = promptsFor(q.promptVersion);
  const [vector] = await embed(ai, [q.question]);
  const res = await index.query(vector!, { topK: 5, filter: { schoolId: q.schoolId }, returnMetadata: "all" });
  // defence in depth: drop anything that is not this school's even if the filter misbehaves
  const clauses = res.matches.filter((m) => m.metadata?.schoolId === q.schoolId && m.score > 0.3).map((m) => ({ chunkId: m.id, text: String(m.metadata?.text ?? "") }));
  const notFound: PolicyAnswer = { found: false, answer: "I couldn't find this in the school's policy. Please ask your teacher or the office.", promptVersion: prompts.version };
  if (!clauses.length) return notFound;

  const out = await client.complete({
    task: "answer_policy", tier: "fast", promptVersion: prompts.version, system: prompts.answer.system,
    user: `Question:\n${dataBlock("question", q.question)}\n\nClauses:\n${clauses.map((c) => dataBlock(c.chunkId, c.text)).join("\n")}`,
    schema: Answer, input: { question: q.question, clauses }, schoolId: q.schoolId, correlationId: q.correlationId, maxTokens: 400,
  });
  const a = out.data;
  const source = clauses.find((c) => c.chunkId === a.chunkId);
  // the quote must really be in the clause it names, or we do not show an answer
  if (!a.found || !source || !squash(source.text).includes(squash(a.quote)) || !a.quote.trim()) return notFound;
  return { found: true, answer: a.answer, quote: a.quote, chunkId: a.chunkId, docId: a.chunkId.split(":")[0], promptVersion: prompts.version };
}

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
