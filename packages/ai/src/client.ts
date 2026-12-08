// Model client: OpenRouter's OpenAI-compatible chat API, optionally through Cloudflare AI Gateway.
// Every attempt (first try, retry, fallback) writes one ai_runs row through the RunSink.
import { z } from "zod";
import { aiRuns } from "@hallpass/db/schema";
import type { DB } from "@hallpass/db";

export type Tier = "fast" | "smart";
export type RunRow = typeof aiRuns.$inferInsert;
export type RunSink = (row: RunRow) => Promise<void> | void;

export type ModelRequest = {
  task: string; // classify_intent, extract_brief, answer_policy, ...
  tier: Tier;
  promptVersion: string;
  system: string;
  user: string;
  schema?: z.ZodType; // JSON output validated against this; absent = plain text
  input?: unknown; // the structured input the prompt was rendered from; fakes read this
  schoolId?: string;
  correlationId: string;
  maxTokens?: number;
};
export type ModelResult<T = unknown> = { data: T; text: string; model: string; runId: string };

export interface ModelClient {
  complete<T>(req: ModelRequest & { schema: z.ZodType<T> }): Promise<ModelResult<T>>;
  complete(req: ModelRequest): Promise<ModelResult<string>>;
}

export type ClientEnv = {
  OPENROUTER_API_KEY?: string;
  MODEL_FAST?: string;
  MODEL_SMART?: string;
  MODEL_FALLBACK?: string;
  AI_GATEWAY_URL?: string; // e.g. https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/openrouter
};

// Checked against openrouter.ai/api/v1/models on 2026-12-08.
export const DEFAULT_MODELS = { fast: "anthropic/claude-haiku-5.5", smart: "anthropic/claude-sonnet-5.5", fallback: "google/gemini-3.5-flash-lite" };

export class ModelError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}

type Usage = { prompt_tokens?: number; completion_tokens?: number; cost?: number };

export function openRouterClient(env: ClientEnv, sink: RunSink, opts: { timeoutMs?: number; fetch?: typeof fetch } = {}): ModelClient {
  const base = (env.AI_GATEWAY_URL || "https://openrouter.ai/api/v1").replace(/\/$/, "");
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 20_000;

  async function attempt(req: ModelRequest, model: string) {
    const body: Record<string, unknown> = {
      model,
      messages: [{ role: "system", content: req.system }, { role: "user", content: req.user }],
      max_tokens: req.maxTokens ?? 1200,
      temperature: 0,
      usage: { include: true },
    };
    // Fast-tier calls are routing and short text: reasoning tokens ate the whole budget and returned no JSON.
    if (req.tier === "fast") body.reasoning = { enabled: false };
    if (req.schema) {
      body.response_format = { type: "json_schema", json_schema: { name: req.task, schema: z.toJSONSchema(req.schema, { io: "input", unrepresentable: "any" }) } };
    }
    const res = await doFetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.OPENROUTER_API_KEY}`, "content-type": "application/json", "x-title": "Hallpass" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new ModelError(`http_${res.status}: ${(await res.text()).slice(0, 200)}`, res.status === 429 || res.status >= 500);
    const json = (await res.json()) as { choices?: { message?: { content?: string }; finish_reason?: string }[]; usage?: Usage };
    const choice = json.choices?.[0];
    const text = choice?.message?.content ?? "";
    if (choice?.finish_reason === "length" && req.schema) throw new ModelError("truncated: hit max_tokens", true);
    return { text, usage: json.usage ?? {} };
  }

  return {
    async complete(req: ModelRequest) {
      const primary = req.tier === "smart" ? env.MODEL_SMART || DEFAULT_MODELS.smart : env.MODEL_FAST || DEFAULT_MODELS.fast;
      // first try, one retry on the same model, then the fallback model once
      const plan = [primary, primary, env.MODEL_FALLBACK || DEFAULT_MODELS.fallback];
      let lastError: unknown;
      for (const model of plan) {
        const started = Date.now();
        const runId = crypto.randomUUID();
        const row: RunRow = { id: runId, schoolId: req.schoolId, correlationId: req.correlationId, task: req.task, model, promptVersion: req.promptVersion, ok: false, at: new Date(started) };
        try {
          const { text, usage } = await attempt(req, model);
          Object.assign(row, { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens, costUsd: usage.cost });
          const data = req.schema ? parseJson(text, req.schema) : text;
          await sink({ ...row, ok: true, latencyMs: Date.now() - started });
          return { data, text, model, runId } as ModelResult<never>;
        } catch (e) {
          lastError = e;
          await sink({ ...row, latencyMs: Date.now() - started, error: String((e as Error).message ?? e).slice(0, 500) });
          if (e instanceof ModelError && !e.retryable) break;
        }
      }
      throw lastError;
    },
  } as ModelClient;
}

// Models sometimes wrap JSON in a fence even when asked for a schema.
export function parseJson<T>(text: string, schema: z.ZodType<T>): T {
  const raw = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ModelError("invalid_json", true);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ModelError(`schema: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ").slice(0, 300)}`, true);
  return parsed.data;
}

// Offline client. The handler plays the model: it sees the request and returns the JSON (or text) a model would.
// Output still goes through the same schema validation and run logging as the real client.
export function fakeClient(handler: (req: ModelRequest) => unknown, sink: RunSink = () => {}): ModelClient {
  return {
    async complete(req: ModelRequest) {
      const runId = crypto.randomUUID();
      const started = Date.now();
      const base: RunRow = { id: runId, schoolId: req.schoolId, correlationId: req.correlationId, task: req.task, model: "fake", promptVersion: req.promptVersion, ok: true, at: new Date(started), inputTokens: 0, outputTokens: 0, costUsd: 0 };
      try {
        const out = await handler(req);
        const text = typeof out === "string" ? out : JSON.stringify(out);
        const data = req.schema ? parseJson(text, req.schema) : text;
        await sink({ ...base, latencyMs: Date.now() - started });
        return { data, text, model: "fake", runId } as ModelResult<never>;
      } catch (e) {
        await sink({ ...base, ok: false, latencyMs: Date.now() - started, error: String((e as Error).message) });
        throw e;
      }
    },
  } as ModelClient;
}

// Writes ai_runs rows to D1. A logging failure must never fail the model call.
export function d1RunSink(db: DB): RunSink {
  return async (row) => {
    try {
      await db.insert(aiRuns).values(row);
    } catch (e) {
      console.error("ai_runs insert failed", row.correlationId, e);
    }
  };
}
