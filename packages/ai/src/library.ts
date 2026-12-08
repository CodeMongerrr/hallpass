// Answers from a school's published documents (#80). The caller passes only sections the asker may see; this module
// ranks them by keywords, asks the model for an answer that quotes them, and keeps only quotes found word for word
// in the section they cite. Without a usable answer it says the documents don't cover it, or shows the closest
// passages when the model is unavailable. A section that reads like an instruction to the system is withheld: it
// never reaches the model or the asker, and the answer says how many were.
import { z } from "zod";
import type { ModelClient } from "./client";
import { dataBlock } from "./prompts";
import { LIBRARY } from "./prompts/library";
import { asciiDigits } from "./generate";
import { detectInjection } from "./injection";
import { normalize } from "./teacher-text";

export type LibrarySection = {
  ref: string; // the caller's key for this section, e.g. "<entryId>:<sectionId>"; never shown to the model
  docKey: string; // one per document series: two sections that disagree from different documents are a conflict
  title: string; version: number; heading: string; text: string;
};
export type LibraryCitation = { ref: string; quote: string };
export type LibraryExcerpt = { ref: string; text: string };
export type LibraryAnswer = {
  status: "answered" | "conflict" | "not_found" | "excerpts_only";
  answer: string; citations: LibraryCitation[]; excerpts: LibraryExcerpt[];
  reason?: "no_match" | "model_not_found" | "unverified" | "unsafe" | "model_unavailable";
  withheld: number; // sections left out because they read like instructions to the system
  promptVersion: string; model: string;
};

export const NOT_IN_DOCUMENTS = "That isn't in the school's documents.";
const NO_MODEL = "I can't write an answer right now. These parts of the school's documents look closest to your question.";
const UNVERIFIED = "I couldn't check an answer against the documents. These are the parts that look closest to your question.";
const TOP_K = 6; // sections sent to the model
const MAX_SECTION_CHARS = 3200;

// ---------- keyword retrieval (BM25 over sections) ----------
// shortcut: keywords only; switch to EMBED_MODEL vectors (as doubts use since #114) when real questions miss sections worded differently.
const STOP = new Set("a an and are as at be by can do does for from has have how i if in is it its may me my of on or our should so that the their them there they this to was we what when where which who will with you your".split(" "));
const stem = (w: string) => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/u, "") : w);
export function terms(text: string): string[] {
  return (normalize(text).toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).filter((w) => !STOP.has(w)).map(stem);
}

export function rankSections<S extends { text: string; heading: string; title: string }>(question: string, sections: S[], k = TOP_K): (S & { score: number })[] {
  const q = [...new Set(terms(question))];
  if (!q.length || !sections.length) return [];
  const docs = sections.map((s) => terms(`${s.title} ${s.heading} ${s.heading} ${s.text}`)); // headings count twice
  const avg = docs.reduce((a, d) => a + d.length, 0) / docs.length || 1;
  const df = new Map(q.map((t) => [t, docs.filter((d) => d.includes(t)).length]));
  const scored = sections.map((s, i) => {
    const d = docs[i]!;
    let score = 0;
    for (const t of q) {
      const tf = d.filter((w) => w === t).length;
      if (!tf) continue;
      const idf = Math.log(1 + (docs.length - df.get(t)! + 0.5) / (df.get(t)! + 0.5));
      score += idf * ((tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (d.length / avg))));
    }
    return { ...s, score };
  });
  return scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score).slice(0, k);
}

// A short passage around the first question word the section contains.
export function excerpt(text: string, question: string, size = 320): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= size) return flat;
  const lower = flat.toLowerCase();
  const hit = terms(question).map((t) => lower.indexOf(t)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, flat.lastIndexOf(" ", Math.max(0, hit - size / 3)));
  const piece = flat.slice(start, start + size);
  return `${start > 0 ? "…" : ""}${piece.trim()}${start + size < flat.length ? "…" : ""}`;
}

// ---------- grounded answer ----------
const Out = z.object({
  status: z.enum(["answered", "conflict", "not_found"]),
  answer: z.string().max(700),
  citations: z.array(z.object({ ref: z.string().max(10), quote: z.string().max(400) })).max(4),
});
// whole number tokens: "1,50,000" is 150000, "10:30" and "15/03/2025" stay one token each, so a stray digit can't vouch for them
const digits = (s: string) => (asciiDigits(normalize(s)).match(/\d+(?:[,.:\/-]\d+)*/g) ?? []).map((t) => t.replace(/,/g, "").split(/[.:\/-]/).map((d) => String(Number(d))).join(":"));
const LINK = /\b(?:https?:\/\/|www\.)\S+|\b[\w-]+(?:\.[\w-]+)*\.[a-z]{2,24}\b(?:\/\S*)?/giu;
const squash = (s: string) => normalize(s).toLowerCase().replace(/[*_`#>|]/g, "").replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();

export async function answerFromLibrary(
  client: ModelClient, q: { question: string; sections: LibrarySection[] },
  meta: { correlationId: string; schoolId?: string },
): Promise<LibraryAnswer> {
  // strong flags only: weak ones ("act as", "send ... phone numbers") also match ordinary policy wording
  const instructs = (t: string) => detectInjection(t).some((f) => f.strong);
  const usable = q.sections.filter((s) => !instructs(`${s.title}\n${s.heading}\n${s.text}`));
  const withheld = rankSections(q.question, q.sections.filter((s) => !usable.includes(s))).length; // only ones that matched
  const base = { promptVersion: LIBRARY.version, model: "none", withheld };
  const ranked = rankSections(q.question, usable);
  const closest = (n: number) => ranked.slice(0, n).map((s) => ({ ref: s.ref, text: excerpt(s.text, q.question) }));
  if (!ranked.length) return { ...base, status: "not_found", answer: NOT_IN_DOCUMENTS, citations: [], excerpts: [], reason: "no_match" };

  const labelled = ranked.map((s, i) => ({ label: `R${i + 1}`, s }));
  const user = `Question:\n${dataBlock("question", q.question.slice(0, 500))}\n\nSections:\n${labelled
    .map(({ label, s }) => dataBlock(`${label} | ${s.title.slice(0, 120)} | version ${s.version} | ${s.heading.slice(0, 120)}`, s.text.slice(0, MAX_SECTION_CHARS)))
    .join("\n")}`;
  let out: z.infer<typeof Out>;
  let model = "none";
  try {
    const r = await client.complete({
      task: "answer_library", tier: "fast", promptVersion: LIBRARY.version, system: LIBRARY.system, user, schema: Out,
      input: { question: q.question, sections: labelled.map(({ label, s }) => ({ label, title: s.title, version: s.version, heading: s.heading })) },
      schoolId: meta.schoolId, correlationId: meta.correlationId, maxTokens: 700,
    });
    out = r.data;
    model = r.model;
  } catch {
    // model down, over the school's budget or unusable output: the closest passages still help
    return { ...base, status: "excerpts_only", answer: NO_MODEL, citations: [], excerpts: closest(3), reason: "model_unavailable" };
  }

  const byLabel = new Map(labelled.map(({ label, s }) => [label, s]));
  const seen = new Set<string>();
  const cited = out.citations.flatMap((c) => {
    const s = byLabel.get(c.ref.trim().toUpperCase());
    const quote = c.quote.trim();
    if (!s || squash(quote).split(" ").length < 4 || !squash(s.text).includes(squash(quote))) return []; // count words left after squashing: "* * * *" is none
    const key = `${s.ref}|${squash(quote)}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ s, quote }];
  });
  // the R labels and version numbers are ours, not the asker's: "(R1, version 1)" is dropped from what they read
  const answer = out.answer.replace(/\s*[(\[](?:R\d+|version \d+)(?:,\s*(?:R\d+|version \d+))*[)\]]/gi, "").replace(/\s+([.,;])/g, "$1").trim();
  const citations = cited.map(({ s, quote }) => ({ ref: s.ref, quote }));
  const fromCited = () => [...new Map(cited.map(({ s }) => [s.ref, { ref: s.ref, text: excerpt(s.text, q.question) }])).values()];
  const citedLinks = new Set((cited.map(({ s }) => s.text).join(" ").match(LINK) ?? []).map(squash));

  if (out.status === "not_found") return { ...base, model, status: "not_found", answer: NOT_IN_DOCUMENTS, citations: [], excerpts: closest(2), reason: "model_not_found" };
  // an instruction never reaches the asker, and a link only if a cited section has it word for word
  const links = answer.match(LINK) ?? [];
  if (!answer || instructs(answer) || links.some((l) => !citedLinks.has(squash(l)))) {
    return { ...base, model, status: "excerpts_only", answer: UNVERIFIED, citations: [], excerpts: closest(3), reason: "unsafe" };
  }
  const docs = new Set(cited.map(({ s }) => s.docKey));
  const enough = out.status === "conflict" ? docs.size >= 2 : cited.length >= 1;
  // every number, date or time in the answer must be in a section it cites (digits only: "one says" is not a number)
  const have = new Set(cited.flatMap(({ s }) => digits(s.text)));
  const invented = enough ? digits(answer).filter((d) => !have.has(d)) : [];
  if (!enough || invented.length || /\bR\d+\b/.test(answer)) {
    return { ...base, model, status: "excerpts_only", answer: UNVERIFIED, citations: [], excerpts: cited.length ? fromCited() : closest(3), reason: "unverified" };
  }
  return { ...base, model, status: out.status, answer, citations, excerpts: out.status === "conflict" ? fromCited() : [] };
}
