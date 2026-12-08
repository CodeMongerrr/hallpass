// Voice notes: Workers AI Whisper to text, then the caller routes the text like any typed message.
import type { WorkersAI } from "./extract";
import { runAi, type AiMeta } from "./workers-ai";

export const WHISPER = "@cf/openai/whisper-large-v3-turbo";

export async function transcribe(ai: WorkersAI, audio: ArrayBuffer, meta: AiMeta): Promise<{ text: string; language?: string }> {
  const out = await runAi("transcribe", WHISPER, meta, () => ai.run(WHISPER, { audio: toBase64(audio) }) as Promise<{ text?: string; transcription_info?: { language?: string } }>);
  return { text: (out.text ?? "").trim(), language: out.transcription_info?.language };
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
