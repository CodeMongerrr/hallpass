// Every audit action the Worker writes must be on the trace summary's list, or an admin gets the plain timeline
// for that trace. This fails the moment a seat adds an action without adding it there.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACTIONS } from "@hallpass/core";
import { KNOWN_ACTIONS } from "./messages";

const worker = join(__dirname, "../../../apps/app/worker");
const files = (d: string): string[] => readdirSync(d).flatMap((f) => {
  const p = join(d, f);
  return statSync(p).isDirectory() ? files(p) : /\.ts$/.test(f) && !/\.test\.ts$/.test(f) ? [p] : [];
});

describe("known audit actions", () => {
  it("covers every literal audit action in apps/app/worker", () => {
    const found = new Set<string>();
    for (const f of files(worker)) {
      const s = readFileSync(f, "utf8");
      for (const m of s.matchAll(/(?:audit|auditRow|auditStmt)\w*\(\s*(?:[^,()]*,\s*){0,3}["'`]([a-z_]+(?:\.[a-z_]+)+)["'`]/g)) found.add(m[1]!);
      for (const m of s.matchAll(/action:\s*["'`]([a-z_]+(?:\.[a-z_]+)+)["'`]/g)) found.add(m[1]!);
      for (const m of s.matchAll(/'(?:agent|system|user)', '([a-z_]+(?:\.[a-z_]+)*)'/g)) found.add(m[1]!);
    }
    const known = new Set<string>([...KNOWN_ACTIONS, ...ACTIONS]);
    expect([...found].filter((a) => !known.has(a)).sort()).toEqual([]);
    expect(found.size).toBeGreaterThan(20); // the scan really found the Worker's actions
  });
});
