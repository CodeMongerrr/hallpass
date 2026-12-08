// Model client: OpenRouter's OpenAI-compatible chat API, optionally through Cloudflare AI Gateway.
// Every attempt (first try, retry, fallback) writes one ai_runs row through the RunSink.
import { z } from "zod";
import { dropOptionalNulls, toStrictSchema } from "./strict-schema";
import { AppError, ModelNotConfigured, UpstreamError, ValidationError } from "@hallpass/core";
import { aiRuns, policies } from "@hallpass/db/schema";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { DB } from "@hallpass/db";

export type Tier = "fast" | "smart";
export type RunRow = typeof aiRuns.$inferInsert;
export type RunSink = ((row: RunRow) => Promise<void> | void) & { spentToday?: SpendReader; capFor?: (schoolId: string) => Promise<number | undefined> };
// What a school spent on model calls in the last 24 hours, from ai_runs.
export type SpendReader = (schoolId: string, now: Date) => Promise<number>;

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
  // An image or PDF sent with the user text (vision models read it directly): a photo or scan to transcribe.
  attachment?: { mime: string; base64: string; name?: string };
  timeoutMs?: number; // per attempt; a multi-page transcription needs far more than a routing call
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
  // per school, rolling 24 hours, when the school's policy sets none; OpenRouter calls only (Workers AI runs carry no
  // cost in ai_runs and are not capped). Default DEFAULT_DAILY_CAP_USD.
  AI_DAILY_CAP_USD?: string;
};

export const DEFAULT_DAILY_CAP_USD = 5;

// Checked against openrouter.ai/api/v1/models on 2026-12-08.
export const DEFAULT_MODELS = { fast: "anthropic/claude-haiku-5.5", smart: "anthropic/claude-sonnet-5.5", fallback: "google/gemini-3.5-flash-lite" };

// transport: timeout, network, 408, 429, 5xx -> retry the plan in order.
// model: this model cannot serve the request (400, 402, 404, truncated output) -> skip to a different model.
// client: auth, credits, refusals and other 4xx -> stop (a gateway 401/403/404 first tries direct OpenRouter);
// 401/402 end as ModelNotConfigured and 403 (e.g. moderation) as ValidationError, neither retried by queues.
// schema: output did not validate -> one repair attempt on the same route, then stop.
export class ModelError extends Error {
  constructor(message: string, readonly kind: "transport" | "model" | "client" | "schema", readonly status?: number) {
    super(message);
  }
}

// A missing or rejected key is a setup problem: retrying will not fix it, so queue consumers mark it
// failed at once instead of burning retries.
export { ModelNotConfigured }; // lives in @hallpass/core; re-exported for existing imports

type Usage = { prompt_tokens?: number; completion_tokens?: number; cost?: number };
const DIRECT = "https://openrouter.ai/api/v1";
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function openRouterClient(
  env: ClientEnv & { AI_GATEWAY_TOKEN?: string },
  sink: RunSink,
  opts: { timeoutMs?: number; fetch?: typeof fetch; sleep?: (ms: number) => Promise<unknown>; capUsd?: number; now?: () => Date } = {},
): ModelClient {
  const gateway = env.AI_GATEWAY_URL?.replace(/\/$/, "");
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? sleepMs;
  const timeoutMs = opts.timeoutMs ?? 20_000;

  async function attempt(req: ModelRequest, base: string, model: string, repair?: { bad: string; issues: string }) {
    const userContent = req.attachment
      ? [{ type: "text", text: req.user }, req.attachment.mime === "application/pdf"
        ? { type: "file", file: { filename: req.attachment.name ?? "document.pdf", file_data: `data:application/pdf;base64,${req.attachment.base64}` } }
        : { type: "image_url", image_url: { url: `data:${req.attachment.mime};base64,${req.attachment.base64}` } }]
      : req.user;
    const messages: { role: string; content: unknown }[] = [{ role: "system", content: req.system }, { role: "user", content: userContent }];
    if (repair) {
      messages.push({ role: "assistant", content: repair.bad.slice(0, 4000) }, { role: "user", content: `That reply did not match the JSON schema: ${repair.issues}. Reply again with JSON only, matching the schema exactly.` });
    }
    const body: Record<string, unknown> = { model, messages, max_tokens: req.maxTokens ?? 1200, temperature: 0, usage: { include: true } };
    // Fast-tier calls are routing and short text: reasoning tokens ate the whole budget and returned no JSON.
    if (req.tier === "fast") body.reasoning = { enabled: false };
    if (req.schema) {
      const { json, strict } = schemaFor(req.schema);
      body.response_format = { type: "json_schema", json_schema: { name: req.task, strict: !!strict, schema: strict ?? json } };
      // shortcut: no provider.require_parameters; on 9 Dec 2026 it left no endpoint for Haiku 5.5 (404). Revisit when it does.
    }
    const headers: Record<string, string> = { authorization: `Bearer ${env.OPENROUTER_API_KEY}`, "content-type": "application/json", "x-title": "Hallpass" };
    if (base === gateway) {
      if (env.AI_GATEWAY_TOKEN) headers["cf-aig-authorization"] = `Bearer ${env.AI_GATEWAY_TOKEN}`;
      // Student messages never sit in the gateway's log; ai_runs is the record. Also set off in the gateway settings.
      headers["cf-aig-collect-log"] = "false";
    }
    let res: Response;
    try {
      res = await doFetch(`${base}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(req.timeoutMs ?? timeoutMs) });
    } catch (e) {
      throw new ModelError(`network: ${(e as Error).name}`, "transport");
    }
    // status only: provider error bodies can echo the prompt, and ai_runs keeps metadata only
    if (!res.ok) {
      const st = res.status;
      throw new ModelError(`http_${st}`, st === 408 || st === 429 || st >= 500 ? "transport" : st === 400 || st === 404 ? "model" : "client", st);
    }
    let json: { choices?: { message?: { content?: string }; finish_reason?: string }[]; usage?: Usage };
    try {
      json = await res.json();
    } catch {
      throw new ModelError("bad_response_body", "transport");
    }
    const choice = json.choices?.[0];
    const text = choice?.message?.content ?? "";
    // at temperature 0 the same model truncates again, so move on to another model
    // a cut-off reply is never used: half a JSON object fails, and half a message can drop what matters
    if (choice?.finish_reason === "length") throw new ModelError("truncated: hit max_tokens", "model");
    return { text, usage: json.usage ?? {} };
  }

  // A school over its daily cap gets no more model calls; callers fall back to rules, templates or English.
  // Fails open when the spend can't be read: a logging hiccup must not stop every chat reply.
  // Chat routing is exempt: it decides whether a message is unsafe, its volume is bounded per person by the inbound
  // rate limit, and one noisy sender must not push the whole school onto keyword rules for a day.
  const envCap = Number(env.AI_DAILY_CAP_USD) || DEFAULT_DAILY_CAP_USD;
  async function checkBudget(req: ModelRequest) {
    if (!req.schoolId || !sink.spentToday || req.task === "classify_intent") return;
    let spent: number;
    let cap: number;
    try {
      cap = opts.capUsd ?? (await sink.capFor?.(req.schoolId)) ?? envCap;
      spent = await sink.spentToday(req.schoolId, opts.now?.() ?? new Date());
    } catch (e) {
      console.error(JSON.stringify({ action: "ai_spend_read", outcome: "failed", correlationId: req.correlationId, schoolId: req.schoolId, error: String((e as Error).name) }));
      return;
    }
    if (spent >= cap) {
      console.warn(JSON.stringify({ action: "ai_spend_cap", outcome: "refused", correlationId: req.correlationId, schoolId: req.schoolId, task: req.task, spentUsd: spent, capUsd: cap }));
      throw new ModelNotConfigured(`school daily model budget reached: ${req.task}`, { task: req.task, correlationId: req.correlationId, reason: "daily_cap" });
    }
  }

  return {
    async complete(req: ModelRequest) {
      await checkBudget(req);
      const primary = req.tier === "smart" ? env.MODEL_SMART || DEFAULT_MODELS.smart : env.MODEL_FAST || DEFAULT_MODELS.fast;
      const fallback = env.MODEL_FALLBACK || DEFAULT_MODELS.fallback;
      const base = gateway || DIRECT;
      // try, jittered retry, fallback model; through the gateway first, direct OpenRouter last if the gateway is down
      const plan = [{ base, model: primary }, { base, model: primary }, { base, model: fallback }, ...(gateway ? [{ base: DIRECT, model: fallback }] : [])];
      let repair: { bad: string; issues: string } | undefined;
      let repaired = false;
      let last = "";
      for (let i = 0, n = 0; i < plan.length; n++) {
        const { base: url, model } = plan[i]!;
        if (n > 0 && !repair) await sleep(Math.round(250 * 2 ** Math.min(i, 3) * (0.5 + Math.random())));
        const started = Date.now();
        const runId = crypto.randomUUID();
        const row: RunRow = { id: runId, schoolId: req.schoolId, correlationId: req.correlationId, task: req.task, model, promptVersion: req.promptVersion, ok: false, at: new Date(started) };
        let text = "";
        try {
          const out = await attempt(req, url, model, repair);
          text = out.text;
          Object.assign(row, { inputTokens: out.usage.prompt_tokens, outputTokens: out.usage.completion_tokens, costUsd: out.usage.cost });
          const data = req.schema ? parseJson(text, req.schema, schemaFor(req.schema).json) : text;
          await safeSink(sink, { ...row, ok: true, latencyMs: Date.now() - started });
          return { data, text, model, runId } as ModelResult<never>;
        } catch (e) {
          const err = e instanceof ModelError ? e : new ModelError(String((e as Error).message ?? e), "transport");
          last = err.message.slice(0, 300);
          await safeSink(sink, { ...row, latencyMs: Date.now() - started, error: `${err.kind}: ${last}` });
          if (err.kind === "client") {
            const direct = plan.findIndex((p) => p.base === DIRECT);
            if (url === gateway && [401, 403, 404].includes(err.status ?? 0) && direct > i) { i = direct; repair = undefined; continue; }
            if (err.status === 401 || err.status === 402) throw new ModelNotConfigured(`model key rejected or out of credit: ${req.task}`, { task: req.task, correlationId: req.correlationId, last });
            if (err.status === 403) throw new ValidationError(`model refused the request: ${req.task}`, { task: req.task, correlationId: req.correlationId });
            break;
          }
          if (err.kind === "model") {
            const next = plan.findIndex((p, k) => k > i && (p.model !== model || p.base !== url));
            if (next < 0) break;
            i = next; repair = undefined;
            continue;
          }
          if (err.kind === "schema") {
            if (repaired) break;
            repaired = true;
            repair = { bad: text, issues: err.message };
            continue; // same route, now with the repair prompt
          }
          repair = undefined;
          i++;
        }
      }
      throw new UpstreamError(`model call failed: ${req.task}`, { task: req.task, correlationId: req.correlationId, last });
    },
  } as ModelClient;
}

// The JSON Schema for a zod schema, and its strict form if it has one; built once per schema.
const schemas = new WeakMap<z.ZodType, { json: Record<string, unknown>; strict: Record<string, unknown> | null }>();
function schemaFor(schema: z.ZodType) {
  let s = schemas.get(schema);
  if (!s) {
    const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    s = { json, strict: toStrictSchema(json) };
    schemas.set(schema, s);
  }
  return s;
}

// A logging failure must never fail or repeat a model call.
async function safeSink(sink: RunSink, row: RunRow) {
  try {
    await sink(row);
  } catch (e) {
    console.error(JSON.stringify({ action: "ai_runs_write", outcome: "failed", correlationId: row.correlationId, error: String((e as Error).name) }));
  }
}

// Models sometimes wrap JSON in a fence even when asked for a schema.
export function parseJson<T>(text: string, schema: z.ZodType<T>, json?: Record<string, unknown>): T {
  const raw = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ModelError("invalid_json", "schema");
  }
  const parsed = schema.safeParse(json ? dropOptionalNulls(value, json) : value);
  if (!parsed.success) throw new ModelError(`schema: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ").slice(0, 300)}`, "schema");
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
        await safeSink(sink, { ...base, latencyMs: Date.now() - started });
        return { data, text, model: "fake", runId } as ModelResult<never>;
      } catch (e) {
        const kind = e instanceof ModelError ? e.kind : e instanceof ModelNotConfigured ? "client" : "transport";
        await safeSink(sink, { ...base, ok: false, latencyMs: Date.now() - started, error: `${kind}: ${String((e as Error).message).slice(0, 300)}` });
        if (e instanceof ModelNotConfigured) throw e;
        throw new UpstreamError(`model call failed: ${req.task}`, { task: req.task, correlationId: req.correlationId });
      }
    },
  } as ModelClient;
}

// Writes ai_runs rows to D1. A logging failure must never fail the model call.
export function d1RunSink(db: DB): RunSink {
  const sink: RunSink = async (row) => {
    try {
      await db.insert(aiRuns).values(row);
    } catch (e) {
      console.error(JSON.stringify({ action: "ai_runs_insert", outcome: "failed", correlationId: row.correlationId, schoolId: row.schoolId, error: String((e as Error).name) }));
    }
  };
  // every billed attempt has a row, failed ones included, so this is what the school was charged
  sink.spentToday = async (schoolId, now) => {
    const [r] = await db.select({ usd: sql<number>`coalesce(sum(${aiRuns.costUsd}), 0)` }).from(aiRuns)
      .where(and(eq(aiRuns.schoolId, schoolId), gte(aiRuns.at, new Date(now.getTime() - DAY_MS))));
    return Number(r?.usd ?? 0);
  };
  // the school's own ceiling, from its latest policy
  sink.capFor = async (schoolId) => {
    const [p] = await db.select({ cap: policies.aiDailyCapUsd }).from(policies).where(eq(policies.schoolId, schoolId)).orderBy(desc(policies.version)).limit(1);
    return p?.cap;
  };
  return sink;
}
const DAY_MS = 24 * 60 * 60 * 1000;
