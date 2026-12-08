// School document library (#80): answers come only from published documents the asker may see, cite the active
// version, and open at the cited section; drafts, history, another class and another school never show up.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConflictError, ForbiddenError, NotFoundError, type Actor } from "@hallpass/core";
import { answerFromLibrary, fakeClient, type LibrarySection } from "@hallpass/ai";
import type { DB } from "@hallpass/db";
import { actors, as, fixture, testDb } from "./test-db";
import { library } from "./library";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
beforeAll(async () => { env = await testDb(); db = env.db; await fixture(db); }, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

const lib = (a: Actor) => library(db, a, { correlationId: "corr-test", files: env.files });
const MD: Record<string, string> = {
  v1: "# Reminders\nParents receive reminders between 7 am and 9 pm on school days.\n\n# Fees\nFees are paid each term at the office.",
  v2: "# Reminders\nFrom January, parents receive reminders between 8 am and 8 pm on school days only.\n\n# Fees\nFees are paid each term at the office.",
  staff: "# Cover duty\nTeachers on cover duty sign the register in the staff room before 8 am.",
  class7b: "# Lab safety\nIn 7-B science lab, goggles stay on until the teacher says the bench is clear.",
  draft: "# Trips\nThe winter trip to the planetarium leaves at 6 am.",
};
let n = 0;
// upload as `who` into `classId`, add a library entry and publish it; the converter stub returns the markdown
async function publish(who: Actor, md: string, r: { title: string; kind?: "policy" | "material"; audience: "staff" | "school" | "class"; classId?: string; seriesId?: string; classOfUpload?: string }) {
  const doc = await as(db, who, { files: env.files }).uploadDocument(r.classOfUpload ?? r.classId ?? "c7b", { bytes: new TextEncoder().encode(`%PDF-1.7 ${md} ${n++}`).buffer as ArrayBuffer });
  const e = await lib(who).create({ documentId: doc.id, title: r.title, kind: r.kind ?? "policy", audience: r.audience, classId: r.classId, seriesId: r.seriesId });
  return lib(who).publish(e.id, (id) => as(db, who, { files: env.files }).extractDocument(id, async () => md));
}
// the model plays back the section it is given that contains `phrase`, quoting it
const model = (phrase: string) => fakeClient((req) => {
  const m = [...req.user.matchAll(/<data label="(R\d+) \|[^"]*" id="\w+">\n([\s\S]*?)\n<\/data/g)].find(([, , text]) => text!.includes(phrase));
  return m ? { status: "answered", answer: `The documents say: ${phrase}.`, citations: [{ ref: m[1], quote: phrase }] } : { status: "not_found", answer: "", citations: [] };
});
const seen: LibrarySection[][] = [];
const ask = (who: Actor, question: string, phrase: string) =>
  lib(who).ask(question, (q) => { seen.push(q.sections); return answerFromLibrary(model(phrase), q, { correlationId: "c" }); });

let v1: string, v2: string, staffDoc: string, classDoc: string, draftId: string;
beforeAll(async () => {
  const p1 = await publish(actors.admin, MD.v1!, { title: "Family communication policy", audience: "school" });
  v1 = p1.id;
  v2 = (await publish(actors.admin, MD.v2!, { title: "Family communication policy", audience: "school", seriesId: p1.seriesId })).id;
  staffDoc = (await publish(actors.admin, MD.staff!, { title: "Staff handbook", audience: "staff" })).id;
  classDoc = (await publish(actors.teacher, MD.class7b!, { title: "7-B lab rules", kind: "material", audience: "class", classId: "c7b" })).id;
  const doc = await as(db, actors.admin, { files: env.files }).uploadDocument("c7b", { bytes: new TextEncoder().encode(`%PDF-1.7 ${MD.draft}`).buffer as ArrayBuffer });
  draftId = (await lib(actors.admin).create({ documentId: doc.id, title: "Trips", kind: "policy", audience: "school" })).id;
}, 30_000);

describe("school document library (#80)", () => {
  it("answers from the active version and opens the cited section; the old version is history for staff only", async () => {
    const a = await ask(actors.guardian, "When can parents receive reminders?", "parents receive reminders between 8 am and 8 pm");
    expect(a.status).toBe("answered");
    expect(a.citations).toEqual([expect.objectContaining({ entryId: v2, version: 2, heading: "Reminders", title: "Family communication policy" })]);
    expect(seen.at(-1)!.some((s) => s.ref.startsWith(v1))).toBe(false); // superseded text is never searched
    const open = await lib(actors.guardian).section(v2, a.citations[0]!.sectionId);
    expect(open.section.text).toContain("8 am and 8 pm");
    expect(open.headings.map((h) => h.heading)).toEqual(["Reminders", "Fees"]);
    await expect(lib(actors.guardian).section(v1, 0)).rejects.toBeInstanceOf(NotFoundError);
    expect((await lib(actors.admin).section(v1, 0)).doc.state).toBe("superseded");
  });

  it("never searches or shows drafts, staff-only documents for students and families, or another class's material", async () => {
    const all = (sections: LibrarySection[]) => new Set(sections.map((s) => s.ref.split(":")[0]));
    await ask(actors.student8a, "lab goggles cover duty trip", "goggles stay on");
    const s8 = all(seen.at(-1)!);
    expect([...s8]).toEqual([v2]); // only the school policy
    for (const id of [classDoc, staffDoc, draftId]) await expect(lib(actors.student8a).section(id, 0)).rejects.toBeInstanceOf(NotFoundError);
    expect((await lib(actors.student8a).list()).map((d) => d.id)).toEqual([v2]);

    await ask(actors.student, "lab goggles", "goggles stay on");
    expect(all(seen.at(-1)!)).toEqual(new Set([v2, classDoc]));
    await ask(actors.guardian, "lab goggles", "goggles stay on"); // their child is in 7-B
    expect(all(seen.at(-1)!)).toEqual(new Set([v2, classDoc]));
    await ask(actors.teacher8a, "cover duty", "sign the register");
    expect(all(seen.at(-1)!)).toEqual(new Set([v2, staffDoc]));
    expect((await lib(actors.teacher8a).list()).map((d) => d.id).sort()).toEqual([staffDoc, v2].sort());
    expect((await lib(actors.admin).list()).map((d) => d.id)).toContain(draftId); // the manager sees the draft, labelled
  });

  it("keeps another school out of answers, lists and links", async () => {
    await ask(actors.teacherB, "When can parents receive reminders?", "parents receive reminders");
    expect(seen.at(-1)).toEqual([]);
    expect(await lib(actors.teacherB).list()).toEqual([]);
    await expect(lib(actors.teacherB).section(v2, 0)).rejects.toBeInstanceOf(NotFoundError);
    await expect(lib(actors.teacherB).file(v2)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("says when the documents don't cover it", async () => {
    const a = await ask(actors.guardian, "What is the uniform policy for sports day?", "uniform");
    expect(a).toMatchObject({ status: "not_found", answer: "That isn't in the school's documents.", citations: [] });
  });

  it("only the admin publishes to the school or staff; a teacher publishes to their own class; one publish wins", async () => {
    const doc = await as(db, actors.teacher, { files: env.files }).uploadDocument("c7b", { bytes: new TextEncoder().encode("%PDF-1.7 rights test").buffer as ArrayBuffer });
    await expect(lib(actors.teacher).create({ documentId: doc.id, title: "x", kind: "policy", audience: "school" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(lib(actors.teacher8a).create({ documentId: doc.id, title: "x", kind: "material", audience: "class", classId: "c7b" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(lib(actors.coord7).create({ documentId: doc.id, title: "x", kind: "material", audience: "class", classId: "c7b" })).rejects.toBeInstanceOf(ForbiddenError);
    const e = await lib(actors.teacher).create({ documentId: doc.id, title: "Worksheet", kind: "material", audience: "class", classId: "c7b" });
    const extract = (id: string) => as(db, actors.teacher, { files: env.files }).extractDocument(id, async () => "# One\nSome text here.");
    await lib(actors.teacher).publish(e.id, extract);
    await expect(lib(actors.teacher).publish(e.id, extract)).rejects.toBeInstanceOf(ConflictError);
  });

  it("never lets a library entry open a document its creator couldn't read directly", async () => {
    const other = await as(db, actors.teacher8a, { files: env.files }).uploadDocument("c8a", { bytes: new TextEncoder().encode("%PDF-1.7 8a only").buffer as ArrayBuffer });
    await expect(lib(actors.teacher).create({ documentId: other.id, title: "x", kind: "material", audience: "class", classId: "c7b" })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("gives the closest passages, not an error, when the model is unavailable", async () => {
    const a = await lib(actors.guardian).ask("When can parents receive reminders?", (q) => answerFromLibrary(fakeClient(() => { throw new Error("down"); }), q, { correlationId: "c" }));
    expect(a.status).toBe("excerpts_only");
    expect(a.excerpts[0]).toMatchObject({ entryId: v2, heading: "Reminders" });
    expect(a.excerpts[0]!.text).toContain("8 am and 8 pm");
  });
  it("keeps a new version's readers, and never lets an older draft replace a newer published version", async () => {
    const series = (await lib(actors.admin).list()).find((d) => d.id === v2)!.seriesId;
    const upload = async (txt: string) => (await as(db, actors.admin, { files: env.files }).uploadDocument("c7b", { bytes: new TextEncoder().encode(`%PDF-1.7 ${txt}`).buffer as ArrayBuffer })).id;
    await expect(lib(actors.admin).create({ documentId: await upload("v-staff"), title: "x", kind: "policy", audience: "staff", seriesId: series })).rejects.toThrow(/keeps the document's audience/);
    const d3 = await lib(actors.admin).create({ documentId: await upload("v3"), title: "Family communication policy", kind: "policy", audience: "school", seriesId: series });
    const d4 = await lib(actors.admin).create({ documentId: await upload("v4"), title: "Family communication policy", kind: "policy", audience: "school", seriesId: series });
    expect([d3.version, d4.version]).toEqual([3, 4]);
    const extract = (id: string) => as(db, actors.admin, { files: env.files }).extractDocument(id, async () => "# Reminders\nUpdated text.");
    await lib(actors.admin).publish(d4.id, extract);
    await expect(lib(actors.admin).publish(d3.id, extract)).rejects.toThrow(/version 4 is already published/);
    expect((await lib(actors.guardian).list()).filter((d) => d.seriesId === series).map((d) => d.version)).toEqual([4]);
  });
});
