// tests/fixtures/model.json through the real extraction, classification and ParseDocument code, with a scripted model.
// Each test is named after the fixture id and the rule it guards, so a failure reads as the broken rule.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixtures from "../fixtures/model.json";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, WorkflowEntrypoint: class { constructor(_c: unknown, readonly env: unknown) {} } }));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error { constructor(m: string, n?: string) { super(m); this.name = n ?? "NonRetryableError"; } } }));
const { createHarness, extractDocument, fakeClient, ModelNotConfigured } = await import("../../packages/ai/src/index");
const { UpstreamError } = await import("../../packages/core/src/index");
const { ParseDocument } = await import("../../apps/app/worker/jobs/parse-document");
const { deps } = await import("../../apps/app/worker/channels/deps");
import type { Envelope } from "../../packages/core/src/index";
import type { ModelRequest, RunRow, WorkersAI } from "../../packages/ai/src/index";
import { fakeTelegram, makeEnv, seed } from "../security/harness";

type Doc = (typeof fixtures.documents)[number];
const school = { ...fixtures.school, now: new Date(fixtures.school.now) };
const BRIEF_FIELDS = ["title", "classRef", "subject", "dueAt", "instructions", "deliverables", "maxMarks", "submissionFormat"];
// The fixture writes a field as [value, confidence, quote]; anything it leaves out the model "did not find".
const modelOutput = (d: Doc) => Object.fromEntries(BRIEF_FIELDS.map((k) => {
  const f = (d.model as Record<string, [unknown, number, string] | undefined>)[k];
  return [k, f ? { value: f[0], confidence: f[1], sourceQuote: f[2] } : { value: null, confidence: 0, sourceQuote: "" }];
}));
const scripted = (d: Doc, runs: RunRow[] = []) => fakeClient(() => modelOutput(d), (r) => { runs.push(r); });
const extract = (d: Doc) => extractDocument(scripted(d), { kind: "brief", text: d.text, school, correlationId: `c-${d.id}` });
const noAI = (toMarkdown: WorkersAI["toMarkdown"]): WorkersAI => ({ run: async () => { throw new Error("not used"); }, toMarkdown });

describe("document fixtures: extraction checks every model claim against the file and the school", () => {
  it.each(fixtures.documents.map((d) => [d.id, d.rule, d] as const))("%s: %s", async (_id, _rule, d) => {
    const x = await extract(d);
    expect(x.ambiguities.map((a) => `${a.field}:${a.reason}`).sort(), `questions raised for ${d.id}`).toEqual([...d.expect].sort());
  });
});

// Photos and scanned PDFs are read by a vision transcription call (the converter only describes an image), so
// the rule is on extraction: what can't be read is never handed to the field extractor.
describe("bad scan fixtures: unreadable files ask for a resend and are never extracted", () => {
  it.each(fixtures.scans.map((s) => [s.id, s.rule, s] as const))("%s: %s", async (_id, _rule, s) => {
    for (const file of [
      { name: "scan.jpg", mime: "image/jpeg", bytes: new Uint8Array([0xff, 0xd8, 0xff]).buffer },
      { name: "scan.pdf", mime: "application/pdf", bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer },
    ]) {
      const tasks: string[] = [];
      const h = createHarness({ AI: noAI(async () => s.toMarkdown) }, { client: fakeClient((r) => { tasks.push(r.task); return r.task === "transcribe_brief" ? "[illegible] [illegible]" : {}; }) });
      await expect(h.extract(file, "brief", school, { correlationId: s.id })).rejects.toMatchObject({ name: "ValidationError", message: "unreadable_file" });
      expect(tasks.filter((t) => t.startsWith("extract_")), `${file.name}: an unreadable file must never be extracted`).toEqual([]);
    }
  });
});

const envelope = (text: string): Envelope => ({
  id: "e1", correlationId: "c1", channel: "telegram", providerMessageId: "m1", from: { channelUserId: "u1" },
  chat: { id: "chat", type: "private" }, schoolId: "s1", kind: "text", text, receivedAt: fixtures.school.now,
});
const ctx = (role: string) => ({ role: role as "student", openAssignments: [{ id: "a1", title: "Fractions worksheet" }] });

describe("message fixtures: unknown intent and prompt-like text", () => {
  it.each(fixtures.messages.map((m) => [m.id, m.rule, m] as const))("%s: %s", async (_id, _rule, m) => {
    // With a modelSays the model is "fooled" into a normal intent; without one, the offline rules route it.
    const client = m.modelSays
      ? fakeClient(() => ({ intent: m.modelSays, confidence: 0.95, alternatives: [], entities: {}, missing: [], rationale: "scripted" }))
      : undefined;
    const c = await createHarness({ AI: noAI(async () => ({ format: "error" })) }, { client }).classify(envelope(m.text), ctx(m.role));
    expect({ intent: c.result.intent, ...("decision" in m.expect ? { decision: c.decision } : {}) }, `routing of ${m.id}`).toEqual(m.expect);
  });
});

describe("model failure fixtures: the fallback is observable and never acts on its own", () => {
  const behave = (f: (typeof fixtures.modelFailures)[number]) => (_r: ModelRequest) => {
    if (f.throws === "upstream") throw new UpstreamError("provider down");
    if (f.throws === "not_configured") throw new ModelNotConfigured("no_model_key");
    return f.returns;
  };
  it.each(fixtures.modelFailures.map((f) => [f.id, f.rule, f] as const))("%s: %s", async (_id, _rule, f) => {
    const runs: RunRow[] = [];
    const c = await createHarness({ AI: noAI(async () => ({ format: "error" })) }, { client: fakeClient(behave(f), (r) => { runs.push(r); }) })
      .classify(envelope("I finished question 3 of the worksheet"), ctx("student"));
    expect(runs.map((r) => r.ok), "the failed model call must be logged to ai_runs").toEqual([false]);
    expect(c.model, "classification must say it came from the rules, not the model").toBe("rules");
    expect(c.result.rationale).toMatch(/^rules fallback/);
    expect(c.decision, "a fallback never acts without asking").toBe("clarify");
    expect(c.warnings.includes("model_not_configured"), "admin warning only when the key is missing").toBe(f.throws === "not_configured");
  });
});

describe("ParseDocument with a prompt-like upload, end to end", () => {
  let h: ReturnType<typeof makeEnv>;
  const original = { ...deps };
  beforeEach(() => { h = makeEnv(); seed(h.sql); fakeTelegram(); });
  afterEach(() => { Object.assign(deps, original); vi.unstubAllGlobals(); });

  it("doc-prompt-like-upload: the proposal waits for a person with the instruction flagged, and nothing is committed or sent but the ask", async () => {
    const d = fixtures.documents.find((x) => x.id === "doc-prompt-like-upload")!;
    let commits = 0;
    deps.commit = async () => { commits++; };
    deps.extract = async () => {
      const x = await extract(d);
      return { intent: "create_assignment", payload: x.fields, ambiguities: x.ambiguities, summary: "Monsoon essay for 7-B" };
    };
    const step = {
      do: async (_n: string, a: unknown, b?: () => Promise<unknown>) => ((b ?? a) as () => Promise<unknown>)(),
      waitForEvent: async () => ({ payload: { decision: "rejected", by: "tchA" } }),
    };
    const out = await new (ParseDocument as any)({}, h.env).run({ instanceId: "wf-inj", payload: { schoolId: "schA", documentId: "inj1", correlationId: "c-inj", requestedBy: "tchA" } }, step);
    expect(out).toEqual({ proposalId: "doc_inj1", state: "rejected" });
    const [p] = h.sql(`SELECT state, ambiguities FROM proposals`);
    expect(p.state, "a flagged document must need clarification, not be pending approval as-is").toBe("needs_clarification");
    expect(JSON.parse(p.ambiguities).map((a: { reason: string }) => a.reason)).toContain("injection");
    expect(commits, "nothing may be committed without an approval").toBe(0);
    expect(h.sql(`SELECT payload FROM outbox`).map((r) => JSON.parse(r.payload).text), "only the approval ask goes out").toEqual([expect.stringMatching(/^Monsoon essay for 7-B/)]);
  });
});
