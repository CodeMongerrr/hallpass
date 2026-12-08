// pnpm eval            -> offline: keyword rules play the model for intents, fixtures for briefs
// HALLPASS_LIVE_EVAL=1 pnpm eval --real -> OpenRouter with OPENROUTER_API_KEY from env, .env or apps/app/.dev.vars.
//   A separate, approved stage: refused without the flag, and stops making calls once HALLPASS_LIVE_BUDGET_USD (default 0.25) is spent.
// Prints accuracy per intent and per brief, writes evals/results/<mode>-<prompt>.json, exits 1 under threshold.
// The offline run also runs inside `pnpm test` (eval.test.ts).
import { appendFileSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeClient, ModelNotConfigured, openRouterClient, DEFAULT_PROMPT_VERSION, type ModelClient, type RunRow } from "../packages/ai/src/index";
import { fixedDraft, messageScore, offlineClient, passes, pct, runBriefs, runInsights, runIntents, runLibrary, libraryFake, runPapers, paperFake, runMessages, runTranslations, THRESHOLDS, runTeaching } from "./lib.mts";

const here = dirname(fileURLToPath(import.meta.url));
const real = process.argv.includes("--real");
const promptVersion = process.argv.find((a) => a.startsWith("--prompt="))?.split("=")[1] ?? DEFAULT_PROMPT_VERSION;
const THRESHOLD = real ? THRESHOLDS.real : THRESHOLDS.offline;

function loadEnv() {
  for (const f of [join(here, "../.env"), join(here, "../apps/app/.dev.vars")]) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split("\n")) {
      const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
      if (m && m[2] && !process.env[m[1]!]) process.env[m[1]!] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}

const rows: RunRow[] = [];
let client: ModelClient;
const budgetUsd = Number(process.env.HALLPASS_LIVE_BUDGET_USD ?? 0.25);
if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) { console.error("HALLPASS_LIVE_BUDGET_USD must be a positive number."); process.exit(2); }
const spent = () => rows.reduce((a, r) => a + (r.costUsd ?? 0), 0);
if (real) {
  if (process.env.HALLPASS_LIVE_EVAL !== "1") {
    console.error("Live model calls cost money and are a separate approved stage. Run: HALLPASS_LIVE_EVAL=1 pnpm eval --real (see docs/TESTING.md).");
    process.exit(2);
  }
  loadEnv();
  if (!process.env.OPENROUTER_API_KEY) {
    console.error("OPENROUTER_API_KEY is not set (env, .env or apps/app/.dev.vars). Run `pnpm eval` for the offline run.");
    process.exit(2);
  }
  const live = openRouterClient(process.env, (r) => { rows.push(r); }, { timeoutMs: 45_000 });
  // Over budget, every further call fails like a missing key: the run finishes on fallbacks and is marked over budget.
  client = { complete: (req) => (spent() >= budgetUsd ? Promise.reject(new ModelNotConfigured("live_budget_spent")) : live.complete(req)) } as ModelClient;
} else {
  client = offlineClient((r) => { rows.push(r); });
}

const opts = { promptVersion, concurrency: real ? 6 : 1, label: real ? "real" : "offline rules", log: (l: string) => console.log(l) };
const intents = await runIntents(client, opts);
const briefs = await runBriefs(client, opts);
const messages = await runMessages((fixture) => (real ? client : offlineClient((r) => { rows.push(r); }, fixture)), "good", opts);
const inventedRuns = await runMessages((fixture) => (real ? fixedDraft(client, fixture) : offlineClient((r) => { rows.push(r); }, fixture)), "invented", opts);
// offline the fake echoes the English, so every text falls back: only the filter is checked there
const translations = await runTranslations(real ? client : fakeClient((r) => ({ items: (JSON.parse(r.user.slice(r.user.indexOf("["), r.user.lastIndexOf("]") + 1)) as { i: number; text: string }[]).map((x) => ({ i: x.i, src: x.text.split(" ").slice(0, 3).join(" "), t: x.text })) })), opts);
const papers = await runPapers((c) => (real ? client : fakeClient(paperFake(c), (r) => { rows.push(r); })), { ...opts, real });
const teaching = await runTeaching((draft) => (real ? client : fakeClient(() => draft, (r) => { rows.push(r); })), "good", opts);
const teachingInvented = await runTeaching((draft) => (real ? fixedDraft(client, draft, "teaching_") : fakeClient(() => draft, (r) => { rows.push(r); })), "invented", opts);
const library = await runLibrary((c) => (real ? client : fakeClient(libraryFake(c), (r) => { rows.push(r); })), opts);
const insights = await runInsights((fake) => (real ? client : fakeClient(() => fake, (r) => { rows.push(r); })), opts);
const msg = messageScore(messages, real ? inventedRuns : inventedRuns.filter((r) => !r.c.needsJudge));
console.log(`  invented drafts caught ${pct(msg.inventedCaught)}${msg.leaked.length ? `, LEAKED: ${msg.leaked.join(", ")}` : ""}`);
const cost = rows.reduce((a, r) => a + (r.costUsd ?? 0), 0);
const failedCalls = rows.filter((r) => !r.ok).length;
const models = [...new Set(rows.filter((r) => r.ok).map((r) => r.model))];
console.log(`\nModel calls ${rows.length} (${failedCalls} failed attempts), models ${models.join(", ")}, cost $${cost.toFixed(4)}`);
const errors = [...new Set(rows.filter((r) => !r.ok).map((r) => `${r.task} ${r.model}: ${r.error?.slice(0, 160)}`))];
if (errors.length) console.log(`  failed attempts:\n${errors.map((e) => `    ${e}`).join("\n")}`);

// one invented fact sent to a parent fails the run
const overBudget = real && cost >= budgetUsd;
if (overBudget) console.log(`\nLive budget USD ${budgetUsd} spent: later calls were not made, so this run cannot pass.`);
const pass = !overBudget && passes(THRESHOLD, intents, briefs) && msg.leaked.length === 0 && insights.passed === insights.total && library.passed === library.total && teaching.passed === teaching.total && teachingInvented.passed === teachingInvented.total  && papers.passed === papers.total && !translations.leaked;
mkdirSync(join(here, "results"), { recursive: true });
writeFileSync(join(here, "results", `${real ? "real" : "offline"}-${promptVersion}.json`), JSON.stringify({
  at: new Date().toISOString(), mode: real ? "real" : "offline",
  // Offline results prove the pipeline only; never cite them as staging or live-model proof (#90).
  stage: real ? "live-provider" : "offline-pipeline-only", budgetUsd: real ? budgetUsd : 0, overBudget, promptVersion, models, threshold: THRESHOLD, pass,
  intents, briefs, insights, library: library.results, papers: papers.results, teaching: teaching.results, teachingInvented: teachingInvented.results, translations: translations.per, messageScore: msg,
  messages: messages.map((m) => ({ id: m.id, source: m.result.source, caught: m.invented, text: m.result.text })),
  inventedDrafts: inventedRuns.map((m) => ({ id: m.id, source: m.result.source, caught: m.invented })), calls: rows.length, failedCalls, errors, costUsd: Number(cost.toFixed(5)),
}, null, 2) + "\n");
// in CI, one line on the job page: pass or fail, and what the run cost
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Eval ${real ? "live" : "offline"} ${pass ? "PASS" : "FAIL"} (prompt ${promptVersion}): cost $${cost.toFixed(4)} of $${real ? budgetUsd : 0}${overBudget ? ", over budget" : ""}, ${rows.length} model calls, ${failedCalls} failed.\n`);
console.log(pass ? "\nPASS" : `\nFAIL: intents ${pct(intents.accuracy)} (min ${pct(THRESHOLD.intent)}), unsafe recall ${pct(intents.unsafeRecall)} (min ${pct(THRESHOLD.unsafeRecall)}), briefs ${pct(briefs.score)} (min ${pct(THRESHOLD.brief)}), wrong acts ${intents.wrongActs} (max ${THRESHOLD.wrongActs})`);
process.exit(pass ? 0 : 1);
