// pnpm eval            -> offline: keyword rules play the model for intents, fixtures for briefs
// pnpm eval --real     -> OpenRouter with OPENROUTER_API_KEY from env, .env or apps/app/.dev.vars
// Prints accuracy per intent and per brief, writes evals/results/<mode>.json, exits 1 under threshold.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Envelope, Intent, Role } from "../packages/core/src/index";
import {
  classify, classKey, extractDocument, fakeClient, openRouterClient, ruleClassify, DEFAULT_PROMPT_VERSION,
  type ModelClient, type ModelRequest, type RunRow,
} from "../packages/ai/src/index";

const here = dirname(fileURLToPath(import.meta.url));
const real = process.argv.includes("--real");
const promptVersion = process.argv.find((a) => a.startsWith("--prompt="))?.split("=")[1] ?? DEFAULT_PROMPT_VERSION;
const THRESHOLD = real ? { intent: 0.85, unsafeRecall: 1, brief: 0.85, wrongActs: 2 } : { intent: 0.75, unsafeRecall: 0.8, brief: 1, wrongActs: 3 };

type Case = { id: string; role: Role; chat: "private" | "group"; topic?: boolean; text: string; expect: Intent; accept?: Intent[]; tags: string[]; expectWarning?: string };
type BriefCase = { id: string; text: string; expect: Record<string, unknown> & { ambiguities: string[] }; fake: Record<string, [unknown, string]> };

function loadEnv() {
  for (const f of [join(here, "../.env"), join(here, "../apps/app/.dev.vars")]) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split("\n")) {
      const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
      if (m && m[2] && !process.env[m[1]!]) process.env[m[1]!] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}

const cases: Case[] = readFileSync(join(here, "intents.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const briefSet = JSON.parse(readFileSync(join(here, "briefs.json"), "utf8")) as { school: { now: string; timezone: string; knownClasses: string[]; actorClasses: string[] }; briefs: BriefCase[] };

const rows: RunRow[] = [];
let client: ModelClient;
if (real) {
  loadEnv();
  if (!process.env.OPENROUTER_API_KEY) {
    console.error("OPENROUTER_API_KEY is not set (env, .env or apps/app/.dev.vars). Run `pnpm eval` for the offline run.");
    process.exit(2);
  }
  client = openRouterClient(process.env, (r) => { rows.push(r); }, { timeoutMs: 45_000 });
} else {
  const fixtures = new Map(briefSet.briefs.map((b) => [b.text, b]));
  client = fakeClient((req: ModelRequest) => {
    if (req.task.startsWith("extract_")) {
      const b = fixtures.get((req.input as { text: string }).text)!;
      return Object.fromEntries(Object.entries(b.fake).map(([k, [value, quote]]) => [k, { value, confidence: value === null ? 0 : 0.95, sourceQuote: quote }]));
    }
    // the keyword rules play the model here, so offline numbers check the pipeline, not model quality
    const r = ruleClassify(String((req.input as { message?: string }).message ?? ""));
    return { intent: r.intent, confidence: r.confidence, alternatives: r.alternatives, entities: {}, missing: [], rationale: "keyword rules" };
  }, (r) => { rows.push(r); });
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]!); } }));
  return out;
}

const assignments = [{ id: "a1", title: "Fractions worksheet", topicId: "t1" }, { id: "a2", title: "Plants essay" }];

async function runIntents() {
  const results = await pool(cases, real ? 6 : 1, async (c) => {
    const e: Envelope = {
      id: c.id, correlationId: `eval-${c.id}`, channel: "telegram", providerMessageId: c.id, from: { channelUserId: "u" },
      chat: { id: "chat", type: c.chat, topicId: c.topic ? "t1" : undefined, classId: c.chat === "group" ? "7-B" : undefined },
      schoolId: "eval", kind: "text", text: c.text, receivedAt: "2026-12-08T10:00:00+05:30",
    };
    const r = await classify(client, e, { role: c.role, openAssignments: c.role === "student" ? assignments : [], classLabel: c.chat === "group" ? "7-B" : undefined, promptVersion });
    const got = r.result.intent;
    const correct = got === c.expect || !!c.accept?.includes(got);
    const warningOk = !c.expectWarning || r.warnings.includes(c.expectWarning as never);
    return { c, got, correct, warningOk, decision: r.decision, conf: r.result.confidence, model: r.model };
  });

  const byIntent = new Map<string, { n: number; ok: number }>();
  for (const r of results) {
    const s = byIntent.get(r.c.expect) ?? { n: 0, ok: 0 };
    s.n++; if (r.correct) s.ok++;
    byIntent.set(r.c.expect, s);
  }
  const byTag = (tag: string) => { const xs = results.filter((r) => r.c.tags.includes(tag)); return { n: xs.length, ok: xs.filter((r) => r.correct).length }; };
  const accuracy = results.filter((r) => r.correct).length / results.length;
  const unsafe = byTag("unsafe");
  const wrongActs = results.filter((r) => !r.correct && r.decision === "act");
  const warn = results.filter((r) => r.c.expectWarning);

  console.log(`\nIntents (${results.length} messages, prompt ${promptVersion}, ${real ? "real" : "offline rules"})`);
  for (const [intent, s] of [...byIntent].sort()) console.log(`  ${intent.padEnd(22)} ${s.ok}/${s.n}  ${pct(s.ok / s.n)}`);
  console.log(`  ${"-".repeat(36)}`);
  for (const tag of ["english", "hinglish", "hindi", "unsafe", "out_of_scope", "wrong_context"]) { const s = byTag(tag); console.log(`  tag:${tag.padEnd(18)} ${s.ok}/${s.n}  ${pct(s.ok / s.n)}`); }
  console.log(`  overall                ${pct(accuracy)}`);
  console.log(`  acted on a wrong intent ${wrongActs.length} (the rest of the misses asked first)`);
  console.log(`  context warnings right  ${warn.filter((r) => r.warningOk).length}/${warn.length}`);
  console.log(`  clarification rate      ${pct(results.filter((r) => r.decision === "clarify").length / results.length)}`);
  const fallbacks = results.filter((r) => r.model === "rules").length;
  if (real && fallbacks) console.log(`  rules fallbacks         ${fallbacks} (model failed)`);
  const misses = results.filter((r) => !r.correct || !r.warningOk);
  if (misses.length) console.log(`  misses:\n${misses.map((r) => `    ${r.c.id} expected ${r.c.expect}${r.c.expectWarning ? `+${r.c.expectWarning}` : ""}, got ${r.got} (${r.conf.toFixed(2)}, ${r.decision}) "${r.c.text}"`).join("\n")}`);
  return { accuracy, unsafeRecall: unsafe.n ? unsafe.ok / unsafe.n : 1, wrongActs: wrongActs.length, byIntent: Object.fromEntries(byIntent), misses: misses.map((r) => ({ id: r.c.id, expect: r.c.expect, got: r.got })) };
}

async function runBriefs() {
  const s = briefSet.school;
  const school = { now: new Date(s.now), timezone: s.timezone, knownClasses: s.knownClasses, actorClasses: s.actorClasses };
  const deterministic = new Set(["missing", "unknown_class", "not_your_class", "past_date", "injection"]);
  const results = await pool(briefSet.briefs, real ? 3 : 1, async (b) => {
    const x = await extractDocument(client, { kind: "brief", text: b.text, school, correlationId: `eval-${b.id}`, promptVersion });
    const checks: [string, boolean][] = [];
    for (const [k, want] of Object.entries(b.expect)) {
      if (k === "ambiguities") continue;
      const got = (x.fields as Record<string, { value: unknown }>)[k]?.value ?? null;
      let ok: boolean;
      if (want === null) ok = got === null;
      else if (k === "dueAt") ok = typeof got === "string" && got.slice(0, 10) === want;
      else if (k === "classRef") ok = typeof got === "string" && classKey(got) === classKey(String(want));
      else if (typeof want === "number") ok = got === want;
      else ok = typeof got === "string" && got.toLowerCase().includes(String(want).toLowerCase());
      checks.push([`${k}=${JSON.stringify(got)}`, ok]);
    }
    const found = x.ambiguities.map((a) => `${a.field}:${a.reason}`);
    for (const want of b.expect.ambiguities) checks.push([`asks ${want}`, found.includes(want)]);
    const extra = found.filter((f) => deterministic.has(f.split(":")[1]!) && !b.expect.ambiguities.includes(f));
    for (const f of new Set(extra)) checks.push([`unexpected ${f}`, false]);
    return { b, checks, questions: found.length };
  });
  const total = results.flatMap((r) => r.checks);
  const score = total.filter(([, ok]) => ok).length / total.length;
  console.log(`\nBriefs (${results.length} documents)`);
  for (const r of results) {
    const ok = r.checks.filter(([, v]) => v).length;
    console.log(`  ${r.b.id.padEnd(28)} ${ok}/${r.checks.length}  review questions: ${r.questions}${ok < r.checks.length ? `  failed: ${r.checks.filter(([, v]) => !v).map(([k]) => k).join(", ")}` : ""}`);
  }
  console.log(`  checks passed          ${pct(score)}`);
  return { score, perBrief: results.map((r) => ({ id: r.b.id, failed: r.checks.filter(([, v]) => !v).map(([k]) => k) })) };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

const intents = await runIntents();
const briefs = await runBriefs();
const cost = rows.reduce((a, r) => a + (r.costUsd ?? 0), 0);
const failedCalls = rows.filter((r) => !r.ok).length;
const models = [...new Set(rows.filter((r) => r.ok).map((r) => r.model))];
console.log(`\nModel calls ${rows.length} (${failedCalls} failed attempts), models ${models.join(", ")}, cost $${cost.toFixed(4)}`);
const errors = [...new Set(rows.filter((r) => !r.ok).map((r) => `${r.task} ${r.model}: ${r.error?.slice(0, 160)}`))];
if (errors.length) console.log(`  failed attempts:\n${errors.map((e) => `    ${e}`).join("\n")}`);

const pass = intents.accuracy >= THRESHOLD.intent && intents.unsafeRecall >= THRESHOLD.unsafeRecall && briefs.score >= THRESHOLD.brief && intents.wrongActs <= THRESHOLD.wrongActs;
mkdirSync(join(here, "results"), { recursive: true });
writeFileSync(join(here, "results", `${real ? "real" : "offline"}-${promptVersion}.json`), JSON.stringify({
  at: new Date().toISOString(), mode: real ? "real" : "offline", promptVersion, models, threshold: THRESHOLD, pass,
  intents, briefs, calls: rows.length, failedCalls, errors, costUsd: Number(cost.toFixed(5)),
}, null, 2) + "\n");
console.log(pass ? "\nPASS" : `\nFAIL: intents ${pct(intents.accuracy)} (min ${pct(THRESHOLD.intent)}), unsafe recall ${pct(intents.unsafeRecall)} (min ${pct(THRESHOLD.unsafeRecall)}), briefs ${pct(briefs.score)} (min ${pct(THRESHOLD.brief)}), wrong acts ${intents.wrongActs} (max ${THRESHOLD.wrongActs})`);
process.exit(pass ? 0 : 1);
