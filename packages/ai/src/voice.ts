// Voice notes: Workers AI Whisper to text, then the caller routes the text like any typed message.
import type { RunSink } from "./client";
import type { WorkersAI } from "./extract";

export const WHISPER = "@cf/openai/whisper-large-v3-turbo";

export async function transcribe(ai: WorkersAI, audio: ArrayBuffer, meta: { correlationId: string; schoolId?: string; sink?: RunSink }): Promise<{ text: string; language?: string }> {
  const started = Date.now();
  const row = { id: crypto.randomUUID(), schoolId: meta.schoolId, correlationId: meta.correlationId, task: "transcribe", model: WHISPER, promptVersion: "none", at: new Date(started) };
  try {
    const out = (await ai.run(WHISPER, { audio: toBase64(audio) })) as { text?: string; transcription_info?: { language?: string } };
    await meta.sink?.({ ...row, ok: true, latencyMs: Date.now() - started });
    return { text: (out.text ?? "").trim(), language: out.transcription_info?.language };
  } catch (e) {
    await meta.sink?.({ ...row, ok: false, latencyMs: Date.now() - started, error: String((e as Error).message).slice(0, 500) });
    throw e;
  }
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
