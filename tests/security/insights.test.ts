// Insight batch: a model call only when the evidence moved (3 new items, or any change after a day), never over the
// school's daily ceiling, never with another school's data, and no names or ids in what the model sees.
import { beforeEach, describe, expect, it } from "vitest";
import { createHarness, fakeClient, ModelNotConfigured, type ModelRequest } from "../../packages/ai/src";
import { insightBatch, INSIGHT_DAILY_CEILING_USD } from "../../apps/app/worker/jobs/insights";
import { makeEnv, seed } from "./harness";
import { db as makeDb } from "../../packages/db/src";
import { loadActor } from "../../apps/app/worker/api/repo";
import { chatRepo } from "../../apps/app/worker/api/intents";

const NOW = Date.UTC(2026, 11, 8, 4, 30);
const H = 3_600_000;
let h: ReturnType<typeof makeEnv>;
let calls: ModelRequest[];
const harness = () => createHarness(h.env as never, { client: fakeClient((req) => { calls.push(req); return { summary: "Some students are stuck.", groups: [] }; }) });

const doubt = (id: string, school: string, student: string, asg: string, body: string, at = NOW - H) => {
  h.sql(`INSERT INTO doubts (id, school_id, class_id, student_id, assignment_id, question_ref, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'Q3', 'open', ?, ?)`, id, school, school === "schA" ? "clsA" : "clsB", student, asg, at, at);
  h.sql(`INSERT INTO doubt_messages (id, school_id, doubt_id, author_id, body, internal, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)`, `m${id}`, school, id, "x", body, at);
};
const addStudent = (n: number) => h.sql(`INSERT INTO students (id, school_id, class_id, name, roster_key) VALUES (?, 'schA', 'clsA', ?, ?)`, `st${n}`, `Kid${n} Rao`, `kid${n}`);

beforeEach(() => {
  h = makeEnv(); seed(h.sql); calls = [];
  for (const s of ["A", "B"]) h.sql(`INSERT INTO assignments (id, school_id, class_id, created_by, title, instructions, due_at, state, created_at) VALUES (?, ?, ?, ?, 'Ratios', 'x', ?, 'published', 0)`, `asg${s}`, `sch${s}`, `cls${s}`, `tch${s}`, NOW + 48 * H);
  for (const n of [1, 2, 3, 4, 5, 6]) addStudent(n);
});

describe("insight batch", () => {
  it("waits for three items, then calls the model once; unchanged evidence never calls again", async () => {
    doubt("d1", "schA", "st1", "asgA", "Kid1 here, Q3 cross multiply?");
    doubt("d2", "schA", "st2", "asgA", "Q3 confusing");
    expect((await insightBatch(h.env, NOW, harness())).refreshed).toBe(0);
    doubt("d3", "schA", "st3", "asgA", "what is a ratio");
    expect((await insightBatch(h.env, NOW, harness())).refreshed).toBe(1);
    expect(await insightBatch(h.env, NOW + 15 * 60_000, harness())).toMatchObject({ refreshed: 0 });
    expect(calls).toHaveLength(1);
    // the model sees labels, not names or ids, and nothing from school B
    // Whole words only: a hash in the prompt can contain "d1" or "st1" by chance.
    expect(calls[0]!.user).not.toMatch(/\bKid1\b|\bst1\b|\bd1\b|stuB|Riya/);
    expect(h.sql(`SELECT assignment_id, school_id FROM assignment_insights`)).toEqual([{ assignment_id: "asgA", school_id: "schA" }]);
  });

  it("a refresh the model fails is recorded in Activity under the assignment's story, and the batch goes on", async () => {
    for (const n of [1, 2, 3]) doubt(`d${n}`, "schA", `st${n}`, "asgA", "Q3?");
    const failing = createHarness(h.env as never, { client: fakeClient(() => { throw new Error("model down"); }) });
    expect(await insightBatch(h.env, NOW, failing)).toMatchObject({ refreshed: 0 });
    expect(h.sql(`SELECT correlation_id AS cid, outcome, resource_id AS id, detail FROM audit_events WHERE action = 'model.fallback'`))
      .toEqual([{ cid: "assignment:asgA", outcome: "failed", id: "asgA", detail: JSON.stringify({ task: "insight", result: "failed" }) }]);
  });

  it("one more item waits for a day; three more go at once", async () => {
    for (const n of [1, 2, 3]) doubt(`d${n}`, "schA", `st${n}`, "asgA", "Q3?");
    await insightBatch(h.env, NOW, harness());
    doubt("d4", "schA", "st4", "asgA", "Q3 again");
    await insightBatch(h.env, NOW + H, harness());
    expect(calls).toHaveLength(1);
    await insightBatch(h.env, Date.now() + 25 * H, harness()); // generated_at is wall-clock: a day after it
    expect(calls).toHaveLength(2);
    for (const n of [5, 6]) doubt(`d${n}`, "schA", `st${n}`, "asgA", "Q4?");
    doubt("d7", "schA", "st1", "asgA", "Q5?");
    await insightBatch(h.env, Date.now() + 25 * H, harness());
    expect(calls).toHaveLength(3);
  });

  it("stops a school at its daily ceiling, failing closed", async () => {
    for (const n of [1, 2, 3]) doubt(`d${n}`, "schA", `st${n}`, "asgA", "Q3?");
    h.sql(`INSERT INTO ai_runs (id, school_id, correlation_id, task, model, prompt_version, cost_usd, ok, at) VALUES ('r', 'schA', 'c', 'assignment_insight', 'm', 'v', ?, 1, ?)`, INSIGHT_DAILY_CEILING_USD, NOW - 60_000);
    const r = await insightBatch(h.env, NOW, harness());
    expect(r).toMatchObject({ refreshed: 0, overBudget: ["schA"] });
    expect(calls).toHaveLength(0);
  });

  it("a school over the overall model cap is skipped, and the schools after it still refresh", async () => {
    for (const n of [1, 2, 3]) doubt(`d${n}`, "schA", `st${n}`, "asgA", "Q3?");
    for (const n of [1, 2, 3]) doubt(`b${n}`, "schB", "stuB", "asgB", "Q2?");
    const capped = createHarness(h.env as never, { client: fakeClient((req) => {
      if (req.schoolId === "schA") throw new ModelNotConfigured("cap", { reason: "daily_cap" });
      calls.push(req); return { summary: "Some students are stuck.", groups: [] };
    }) });
    const r = await insightBatch(h.env, NOW, capped);
    expect(r).toMatchObject({ refreshed: 1, overBudget: ["schA"] });
    expect(calls.map((c) => c.schoolId)).toEqual(["schB"]);
  });

  // Regression (#81, #95): the hash the batch stores is the one Backend's "stale" check computes.
  it("a refreshed insight reads as fresh, and goes stale when a doubt gets a new reply", async () => {
    for (const n of [1, 2, 3]) doubt(`d${n}`, "schA", `st${n}`, "asgA", "Q3?");
    expect((await insightBatch(h.env, NOW, harness())).refreshed).toBe(1);
    const db = makeDb(h.env.DB as never);
    const repo = chatRepo(h.env as never, db, (await loadActor(db, "tchA"))!, "t");
    expect((await repo.assignmentInsight("asgA"))!.stale).toBe(false);
    h.sql(`INSERT INTO doubt_messages (id, school_id, doubt_id, author_id, body, internal, created_at) VALUES ('m2', 'schA', 'd1', 'x', 'still stuck', 0, ?)`, NOW);
    expect((await repo.assignmentInsight("asgA"))!.stale).toBe(true);
  });
});
