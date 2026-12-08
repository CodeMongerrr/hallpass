// pnpm eval            -> offline: keyword rules play the model for intents, fixtures for briefs
// pnpm eval --real     -> OpenRouter with OPENROUTER_API_KEY from env, .env or apps/app/.dev.vars
// Prints accuracy per intent and per brief, writes evals/results/<mode>-<prompt>.json, exits 1 under threshold.
// The offline run also runs inside `pnpm test` (eval.test.ts).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeClient, openRouterClient, DEFAULT_PROMPT_VERSION, type ModelClient, type RunRow } from "../packages/ai/src/index";
import { fixedDraft, messageScore, offlineClient, passes, pct, runBriefs, runInsights, runIntents, runMessages, runTranslations, THRESHOLDS } from "./lib.mts";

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
if (real) {
  loadEnv();
  if (!process.env.OPENROUTER_API_KEY) {
    console.error("OPENROUTER_API_KEY is not set (env, .env or apps/app/.dev.vars). Run `pnpm eval` for the offline run.");
    process.exit(2);
  }
  client = openRouterClient(process.env, (r) => { rows.push(r); }, { timeoutMs: 45_000 });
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
const pass = passes(THRESHOLD, intents, briefs) && msg.leaked.length === 0 && insights.passed === insights.total && !translations.leaked;
mkdirSync(join(here, "results"), { recursive: true });
writeFileSync(join(here, "results", `${real ? "real" : "offline"}-${promptVersion}.json`), JSON.stringify({
  at: new Date().toISOString(), mode: real ? "real" : "offline", promptVersion, models, threshold: THRESHOLD, pass,
  intents, briefs, insights, translations: translations.per, messageScore: msg,
  messages: messages.map((m) => ({ id: m.id, source: m.result.source, caught: m.invented, text: m.result.text })),
  inventedDrafts: inventedRuns.map((m) => ({ id: m.id, source: m.result.source, caught: m.invented })), calls: rows.length, failedCalls, errors, costUsd: Number(cost.toFixed(5)),
}, null, 2) + "\n");
console.log(pass ? "\nPASS" : `\nFAIL: intents ${pct(intents.accuracy)} (min ${pct(THRESHOLD.intent)}), unsafe recall ${pct(intents.unsafeRecall)} (min ${pct(THRESHOLD.unsafeRecall)}), briefs ${pct(briefs.score)} (min ${pct(THRESHOLD.brief)}), wrong acts ${intents.wrongActs} (max ${THRESHOLD.wrongActs})`);
process.exit(pass ? 0 : 1);
