// Translate control on the parent portal: teacher-written values only (titles, notes, feedback). Fixed UI words
// come from a static dictionary in the app. One batched model call per page view for the texts not yet cached;
// every translation is checked to keep names, numbers, dates and negation, or the English text is shown.
// Known names (the roster) become placeholders before hashing, the call and the cache, so no stored row and no
// prompt holds a child's name; they are put back after.
import { z } from "zod";
import { and, eq, inArray } from "drizzle-orm";
import type { DB } from "@hallpass/db";
import { translationCache } from "@hallpass/db/schema";
import type { ModelClient, RunSink } from "./client";
import { dataBlock } from "./prompts";
import { TRANSLATE } from "./prompts/translate";
import { detectInjection } from "./injection";
import { normalize, safeTeacherText, unsafeForParents } from "./teacher-text";

export const TRANSLATE_LANGS = { hi: "Hindi", kn: "Kannada", ta: "Tamil", mr: "Marathi", bn: "Bengali" } as const;
export type TranslateLang = keyof typeof TRANSLATE_LANGS;
const SCRIPT: Record<TranslateLang, RegExp> = {
  hi: /\p{Script=Devanagari}/u, mr: /\p{Script=Devanagari}/u, kn: /\p{Script=Kannada}/u, ta: /\p{Script=Tamil}/u, bn: /\p{Script=Bengali}/u,
};
// A "not" in the English must survive as a negation in the translation, and none may appear from nowhere.
const NEG_EN = /\b(not|no|never|don't|do not|doesn't|didn't|isn't|aren't|won't|cannot|can't|without)\b/i;
// Whole words ("ना" is inside "करना"); Kannada and Tamil negative verb endings are suffixes by nature.
const word = (alts: string) => new RegExp(`(?<![\\p{L}\\p{M}])(?:${alts})(?![\\p{L}\\p{M}])`, "u");
const NEG: Record<TranslateLang, RegExp> = {
  hi: word("नहीं|मत|ना|न|बिना"), mr: word("नाही|नका|नये|न|विना"), bn: word("না|নয়|নি|ছাড়া"),
  kn: /ಇಲ್ಲ|ಬೇಡ|ಬಾರದು|ದೆ(?![\p{L}\p{M}])|ಹೊರತು/u, ta: /இல்லை|வேண்டாம்|கூடாது|ாமல்|இன்றி/u,
};
export const TRANSLATE_BATCH = 50;
const BATCH_CHARS = 1500; // a batch's source size: the reply (3-5x longer in Indic scripts) must fit maxTokens
const D1_ROWS = 15; // D1 allows 100 bound parameters: 6 columns x 15 rows, 90 hashes per lookup
const D1_KEYS = 90;

// source "original": not translated (unsupported language, filtered text, failed check or model error)
export type Translated = { text: string; source: "cache" | "model" | "original"; reason?: string };
export type TranslateCache = {
  get(keys: { hash: string; lang: string }[]): Promise<Map<string, string>>; // key: `${hash}:${lang}`
  put(rows: { hash: string; lang: string; text: string; model: string }[]): Promise<void>;
};

// each item echoes the start of its source, so a translation filed under the wrong index is caught
const Out = z.object({ items: z.array(z.object({ i: z.number().int().min(0), src: z.string().max(80), t: z.string().max(4000) })).max(TRANSLATE_BATCH) });

async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// "Aarav, please see Ms Rao" with keep ["Aarav Shah", "Ms Rao"] -> "⟦1⟧, please see ⟦2⟧"
export function maskNames(text: string, keep: string[]): { masked: string; names: string[] } {
  const words = [...new Set(keep.flatMap((k) => [k, ...k.split(/\s+/)]).map((w) => w.trim()).filter((w) => w.length > 1))].sort((a, b) => b.length - a.length);
  const names: string[] = [];
  let masked = text;
  for (const w of words) {
    masked = masked.replace(new RegExp(`(^|[^\\p{L}\\p{M}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^\\p{L}\\p{M}])`, "gu"), (_m, pre: string) => {
      if (!names.includes(w)) names.push(w);
      return `${pre}⟦${names.indexOf(w) + 1}⟧`;
    });
  }
  return { masked, names };
}
const unmask = (t: string, names: string[]) => t.replace(/⟦(\d+)⟧/g, (m, n: string) => names[Number(n) - 1] ?? m);

// What a translation must keep exactly: every digit run (so dates keep their day and year), every name placeholder,
// and codes like "Q3" or "7-B". Month and day names and ordinary title words may be translated.
export function keptTokens(s: string): string[] {
  return s.match(/\p{Nd}+|⟦\d+⟧|\b[A-Za-z]+-?\d+[A-Za-z]?\b|\b\d+-?[A-Za-z]\b/gu) ?? [];
}

export function translationProblems(source: string, out: string, lang: TranslateLang): string[] {
  const t = out.trim();
  if (!t) return ["empty"];
  const problems: string[] = [];
  for (const k of new Set(keptTokens(source))) if (t.split(k).length < source.split(k).length) problems.push(`lost: ${k}`);
  // no new digits or placeholders: the translation may not invent or convert a number or a name
  const src = new Set(source.match(/\p{Nd}+|⟦\d+⟧/gu) ?? []);
  for (const d of t.match(/\p{Nd}+|⟦\d+⟧/gu) ?? []) if (!src.has(d)) problems.push(`new: ${d}`);
  if (NEG_EN.test(source) !== NEG[lang].test(t)) problems.push(NEG_EN.test(source) ? "negation lost" : "negation added");
  if (/\p{L}/u.test(source.replace(/\b[A-Z][A-Za-z0-9]*\b|⟦\d+⟧/g, "")) && !SCRIPT[lang].test(t)) problems.push("not in target script");
  if (t.length > source.length * 4 + 20 || t.length * 4 + 10 < source.length) problems.push("length");
  if (unsafeForParents(t).length || detectInjection(t).length) problems.push("unsafe wording");
  return problems;
}

const firstWords = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}⟦⟧\s]/gu, "").split(/\s+/).filter(Boolean).slice(0, 3).join(" ");

export async function translateValues(
  client: ModelClient, texts: string[], lang: string,
  // keep: every name the page can show (the class roster, the teacher): masked out of the prompt and the cache
  meta: { correlationId: string; schoolId?: string; sink?: RunSink; cache?: TranslateCache; keep: string[] },
): Promise<Translated[]> {
  const out: Translated[] = texts.map((t) => ({ text: t, source: "original" as const }));
  if (!(lang in TRANSLATE_LANGS)) return out.map((o) => ({ ...o, reason: "unsupported_language" }));
  const L = lang as TranslateLang;

  // teacher text runs through the same filter as digests: risky text is never translated
  const todo: { i: number; masked: string; names: string[]; hash: string }[] = [];
  for (const [i, raw] of texts.entries()) {
    const text = normalize(raw).replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (!safeTeacherText(text)) { out[i]!.reason = "filtered"; continue; }
    const { masked, names } = maskNames(text, meta.keep);
    todo.push({ i, masked, names, hash: await sha256(`${TRANSLATE.version}\n${masked}`) });
  }
  if (!todo.length) return out;

  let hits = new Map<string, string>();
  try {
    hits = (await meta.cache?.get(todo.map((x) => ({ hash: x.hash, lang: L })))) ?? hits;
  } catch (e) {
    console.error(JSON.stringify({ action: "translate_cache_get", outcome: "failed", correlationId: meta.correlationId, error: (e as Error).name }));
  }
  const misses = todo.filter((x) => {
    const hit = hits.get(`${x.hash}:${L}`);
    if (hit !== undefined) out[x.i] = { text: unmask(hit, x.names), source: "cache" };
    return hit === undefined;
  });
  if (todo.length > misses.length) {
    await meta.sink?.({ id: crypto.randomUUID(), schoolId: meta.schoolId, correlationId: meta.correlationId, task: "translate", model: "cache", promptVersion: TRANSLATE.version, ok: true, cacheHit: true, costUsd: 0, latencyMs: 0, at: new Date() });
  }

  // the same text twice on one page is translated once; batches are sized by characters
  const unique = [...new Map(misses.map((m) => [m.hash, m])).values()];
  const batches: (typeof unique)[] = [];
  for (const u of unique) {
    const last = batches.at(-1);
    if (last && last.length < TRANSLATE_BATCH && last.reduce((n, x) => n + x.masked.length, 0) + u.masked.length <= BATCH_CHARS) last.push(u);
    else batches.push([u]);
  }
  const done: { hash: string; lang: string; text: string; model: string }[] = [];
  for (const batch of batches) {
    let res: { data: z.infer<typeof Out>; model: string };
    try {
      res = await client.complete({
        task: "translate", tier: "fast", promptVersion: TRANSLATE.version, system: TRANSLATE.system,
        user: `Language: ${TRANSLATE_LANGS[L]}\n${dataBlock("items", JSON.stringify(batch.map((x, k) => ({ i: k, text: x.masked }))))}`,
        schema: Out, input: { lang: L, texts: batch.map((x) => x.masked) }, schoolId: meta.schoolId, correlationId: meta.correlationId,
        maxTokens: Math.min(8000, 300 + batch.reduce((n, x) => n + x.masked.length * 5, 0)),
      });
    } catch {
      for (const x of batch) for (const m of misses) if (m.hash === x.hash) out[m.i]!.reason = "model_error";
      continue; // the page still shows the English text; ai_runs has the failure
    }
    const byIndex = new Map(res.data.items.map((it) => [it.i, it]));
    for (const [k, x] of batch.entries()) {
      const it = byIndex.get(k);
      const problems = !it ? ["missing"] : firstWords(it.src) !== firstWords(x.masked) ? ["wrong item"] : translationProblems(x.masked, it.t, L);
      for (const m of misses) {
        if (m.hash !== x.hash) continue;
        out[m.i] = problems.length ? { text: texts[m.i]!, source: "original", reason: problems.join("; ") } : { text: unmask(it!.t.trim(), m.names), source: "model" };
      }
      if (!problems.length) done.push({ hash: x.hash, lang: L, text: it!.t.trim(), model: res.model });
    }
  }
  try {
    if (done.length) await meta.cache?.put(done);
  } catch (e) {
    // the page already has its translations; the next view will translate (and try to cache) again
    console.error(JSON.stringify({ action: "translate_cache_put", outcome: "failed", correlationId: meta.correlationId, error: (e as Error).name }));
  }
  return out;
}

// D1 cache, shared by all schools (rows hold placeholders, never names): the same text is translated once ever per
// language and prompt version. Reads and writes are chunked to stay under D1's 100 bound parameters.
export function d1TranslateCache(db: DB): TranslateCache {
  return {
    async get(keys) {
      const found = new Map<string, string>();
      if (!keys.length) return found;
      const lang = keys[0]!.lang;
      for (let i = 0; i < keys.length; i += D1_KEYS) {
        const rows = await db.select().from(translationCache).where(and(
          eq(translationCache.lang, lang), eq(translationCache.promptVersion, TRANSLATE.version),
          inArray(translationCache.textHash, keys.slice(i, i + D1_KEYS).map((k) => k.hash)),
        ));
        for (const r of rows) found.set(`${r.textHash}:${r.lang}`, r.text);
      }
      return found;
    },
    async put(rows) {
      for (let i = 0; i < rows.length; i += D1_ROWS) {
        await db.insert(translationCache)
          .values(rows.slice(i, i + D1_ROWS).map((r) => ({ textHash: r.hash, lang: r.lang, text: r.text, model: r.model, promptVersion: TRANSLATE.version, createdAt: new Date() })))
          .onConflictDoNothing();
      }
    },
  };
}
