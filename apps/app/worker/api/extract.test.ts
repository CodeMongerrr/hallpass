import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ForbiddenError, NotFoundError } from "@hallpass/core";
import { schema as t, type DB } from "@hallpass/db";
import { actors, as, fixture, testDb } from "./test-db";
import { splitSections } from "./repo";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
beforeAll(async () => { env = await testDb(); db = env.db; await fixture(db); }, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

const pdf = new TextEncoder().encode("%PDF-1.7 unit test paper").buffer as ArrayBuffer;
const MD = "Read all questions.\n\n# Section A\nQ1. What is 1/2 + 1/4?\n\n## Section B\nQ2. Explain equivalent fractions.";

describe("splitSections", () => {
  it("cuts at headings, keeps the intro, and splits long or heading-less text at paragraphs", () => {
    expect(splitSections(MD).map((s) => [s.id, s.heading])).toEqual([[0, "Introduction"], [1, "Section A"], [2, "Section B"]]);
    expect(splitSections("# Only\nbody")[0]).toEqual({ id: 0, heading: "Only", text: "body" });
    const long = Array.from({ length: 10 }, (_, i) => `Paragraph ${i} ${"x".repeat(900)}`).join("\n\n");
    const parts = splitSections(long);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.every((p) => p.text.length <= 3000 + 1000)).toBe(true);
    expect(parts[0]!.heading).toBe("Introduction (part 1)");
  });
});

describe("documents and extracts", () => {
  let docId: string;
  it("stores a teacher's upload once and refuses other classes and students", async () => {
    const d = await as(db, actors.teacher, { files: env.files }).uploadDocument("c7b", { bytes: pdf });
    expect(d).toMatchObject({ mime: "application/pdf", type: "assignment_brief" });
    docId = d.id;
    expect((await as(db, actors.teacher, { files: env.files }).uploadDocument("c7b", { bytes: pdf })).id).toBe(d.id);
    await expect(as(db, actors.teacher8a, { files: env.files }).uploadDocument("c7b", { bytes: pdf })).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.student, { files: env.files }).uploadDocument("c7b", { bytes: pdf })).rejects.toThrow(ForbiddenError);
  });

  it("extracts once, then serves the cached sections; only chosen sections come back", async () => {
    let calls = 0;
    const convert = async () => { calls++; return MD; };
    const first = await as(db, actors.teacher, { files: env.files }).extractDocument(docId, convert);
    expect(first).toMatchObject({ cached: false, extractorVersion: "md-v2", sections: [{ id: 0, heading: "Introduction" }, { id: 1, heading: "Section A" }, { id: 2, heading: "Section B" }] });
    expect((await as(db, actors.admin, { files: env.files }).extractDocument(docId, convert)).cached).toBe(true);
    expect(calls).toBe(1);
    await db.update(t.documentExtracts).set({ extractorVersion: "md-v1" }).where(eq(t.documentExtracts.documentId, docId));
    expect((await as(db, actors.teacher, { files: env.files }).extractDocument(docId, convert)).cached).toBe(false);
    expect(calls).toBe(2);
    const some = await as(db, actors.teacher, { files: env.files }).extractSections(docId, [2]);
    expect(some.sections).toEqual([{ id: 2, heading: "Section B", text: "Q2. Explain equivalent fractions." }]);
    expect((await db.select().from(t.documentExtracts).where(eq(t.documentExtracts.documentId, docId)))).toHaveLength(1);
  });

  it("keeps extracts to the class's staff", async () => {
    await expect(as(db, actors.teacher8a, { files: env.files }).extractDocument(docId, async () => "x")).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.student, { files: env.files }).extractSections(docId, [0])).rejects.toThrow(ForbiddenError);
    await expect(as(db, actors.teacherB, { files: env.files }).extractSections(docId, [0])).rejects.toThrow(NotFoundError);
  });
});
