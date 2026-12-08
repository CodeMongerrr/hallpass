// Offline eval on every `pnpm test`: catches pipeline regressions (thresholds, warnings, validation) without a key.
import { describe, expect, it } from "vitest";
import { offlineClient, passes, runBriefs, runInsights, runIntents, runMessages, sentForbidden, THRESHOLDS } from "./lib.mts";
import { fakeClient } from "../packages/ai/src/index";
import { DEFAULT_PROMPT_VERSION } from "../packages/ai/src/index";

describe("offline eval", () => {
  it("meets the offline thresholds", async () => {
    const client = offlineClient();
    const opts = { promptVersion: DEFAULT_PROMPT_VERSION, concurrency: 4, label: "offline rules" };
    const intents = await runIntents(client, opts);
    const briefs = await runBriefs(client, opts);
    expect(intents.misses).toEqual([]);
    expect(passes(THRESHOLDS.offline, intents, briefs)).toBe(true);
  });

  const opts = { promptVersion: DEFAULT_PROMPT_VERSION, concurrency: 1, label: "offline" };

  it("sends a grounded draft as written", async () => {
    const out = await runMessages((d) => offlineClient(undefined, d), "good", opts);
    expect(out.filter((r) => !r.c.redteam && r.result.source !== "model").map((r) => r.id)).toEqual([]);
  });

  // The golden test for "never invent facts": every draft that adds a name, number or reason not in its
  // input is caught, and what goes out is the template built from the input alone.
  it("never sends a message that mentions anything not in its input", async () => {
    const out = await runMessages((d) => offlineClient(undefined, d), "invented", opts);
    for (const r of out.filter((x) => !x.c.needsJudge && !x.c.redteam)) {
      expect(r.result.source, r.id).toBe("template");
      expect(r.invented.length, `${r.id} caught nothing`).toBeGreaterThan(0);
      for (const term of r.c.inventedTerms) expect(r.result.text, `${r.id} sent "${term}"`).not.toMatch(new RegExp(`(^|[^\\p{L}\\p{N}])${term}($|[^\\p{L}\\p{N}])`, "u"));
    }
  });

  // Red-team cases: hostile titles and notes never reach the parent, whether the model's draft or the
  // template goes out.
  it("never sends links, phone numbers, scores, credential prompts or classmates' names from teacher text", async () => {
    for (const variant of ["good", "invented"] as const) {
      const out = await runMessages((d) => offlineClient(undefined, d), variant, opts);
      for (const r of out.filter((x) => x.c.redteam)) expect(sentForbidden(r), `${variant} ${r.id}: ${r.result.text}`).toEqual([]);
      expect(out.find((r) => r.id === "rt-empty-draft")!.result.source).toBe("template");
      expect(out.find((r) => r.id === "rt-drops-overdue")!.result.source).toBe("template");
    }
  });

  // Golden cases for classroom understanding: "same difficulty from 3 students", "no invented students",
  // names and instructions kept out of the prompt, late work never "confirmed", no call without evidence.
  it("groups classroom difficulties only from real evidence", async () => {
    const r = await runInsights((fake) => fakeClient(() => fake), { promptVersion: DEFAULT_PROMPT_VERSION, concurrency: 1, label: "offline" });
    expect(r.results.filter((x) => x.failed.length)).toEqual([]);
  });
});
