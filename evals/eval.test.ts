// Offline eval on every `pnpm test`: catches pipeline regressions (thresholds, warnings, validation) without a key.
import { describe, expect, it } from "vitest";
import { offlineClient, passes, runBriefs, runIntents, THRESHOLDS } from "./lib.mts";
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
});
