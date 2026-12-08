// Workers AI calls (toMarkdown, Whisper, embeddings) get the same rules as model calls: a timeout, one
// jittered retry, an ai_runs row per attempt, then a typed error the queue consumer can act on.
import { UpstreamError, ValidationError } from "@hallpass/core";
import type { RunSink } from "./client";

export type AiMeta = { correlationId: string; schoolId?: string; sink?: RunSink; timeoutMs?: number; sleep?: (ms: number) => Promise<unknown> };

export async function runAi<T>(task: string, model: string, meta: AiMeta, call: () => Promise<T>): Promise<T> {
  const timeoutMs = meta.timeoutMs ?? 30_000;
  const sleep = meta.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await sleep(Math.round(300 * (0.5 + Math.random())));
    const started = Date.now();
    const row = { id: crypto.randomUUID(), schoolId: meta.schoolId, correlationId: meta.correlationId, task, model, promptVersion: "none", at: new Date(started) };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const out = await Promise.race([call(), new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), timeoutMs); })]);
      await log(meta, { ...row, ok: true, latencyMs: Date.now() - started });
      return out;
    } catch (e) {
      // the file itself is the problem: retrying will not help, and the user should be asked for another format
      if (e instanceof ValidationError) {
        await log(meta, { ...row, ok: false, latencyMs: Date.now() - started, error: `client: ${e.message}` });
        throw e;
      }
      await log(meta, { ...row, ok: false, latencyMs: Date.now() - started, error: `transport: ${(e as Error).name}: ${String((e as Error).message).slice(0, 80)}` });
    } finally {
      clearTimeout(timer);
    }
  }
  throw new UpstreamError(`workers ai failed: ${task}`, { task, correlationId: meta.correlationId });
}

async function log(meta: AiMeta, row: Parameters<RunSink>[0]) {
  try {
    await meta.sink?.(row);
  } catch {
    // logging never fails the call
  }
}
