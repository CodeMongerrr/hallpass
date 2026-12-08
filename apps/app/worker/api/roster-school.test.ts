import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, count, eq } from "drizzle-orm";
import { schema as t, type DB } from "@hallpass/db";
import { actors, as, fixture, testDb } from "./test-db";

let env: Awaited<ReturnType<typeof testDb>>;
let db: DB;
beforeAll(async () => { env = await testDb(); db = env.db; await fixture(db); }, 30_000);
afterAll(async () => { await env.mf.dispose(); }, 30_000);

const students = async () => (await db.select({ n: count() }).from(t.students).where(eq(t.students.schoolId, "A")))[0]!.n;
const src = (table: string, row: number, unclear?: boolean) => ({ table, row, ...(unclear ? { unclear } : {}) });
const Admin = () => as(db, actors.admin);

describe("roster across classes", () => {
  it("groups a two-sheet workbook by class without writing anything", async () => {
    // A term roster: 7-B keeps Riya and Aarav, adds Meera; 8-A lists Riya again with her phone, and a 9-C sheet nobody set up.
    const before = await students();
    const r = await Admin().rosterSchoolReview([
      { name: "Riya Sharma", className: "7-B", guardianPhone: "9876543210", source: src("7-B", 2) },
      { name: "Aarav Shah", className: "7 B", source: src("7-B", 3) },
      { name: "Meera Iyer", className: "7-B", guardianPhone: "98765 43211", source: src("7-B", 4, true) },
      { name: "Arav Shah", className: "7-B", source: src("7-B", 5) },
      { name: "Riya Sharma", className: "8-A", guardianPhone: "9876543210", source: src("8-A", 2) },
      { name: "Dev Patel", className: "8-A", source: src("8-A", 3) },
      { name: "Zoya Khan", className: "9-C", source: src("9-C", 2) },
    ]);
    expect(await students()).toBe(before); // preview writes nothing
    const c7 = r.classes.find((c) => c.classId === "c7b")!;
    expect(c7.rows.map((x) => [x.name, x.group])).toEqual([["Riya Sharma", "existing"], ["Aarav Shah", "existing"], ["Meera Iyer", "decide"], ["Arav Shah", "possible"]]);
    expect(c7.rows[2]!.source).toEqual(src("7-B", 4, true)); // an unclear scanned cell needs a look before it goes in
    const c8 = r.classes.find((c) => c.classId === "c8a")!;
    expect(c8.rows[0]).toMatchObject({ group: "decide", elsewhere: [{ studentId: "s1", className: "7-B", samePhone: true, guardians: 1, linked: true }] });
    expect(c8.rows[1]).toMatchObject({ name: "Dev Patel", group: "new" });
    expect(r.unmatched).toEqual([{ className: "9-C", rows: [src("9-C", 2)], count: 1 }]);
    expect(r.summary).toEqual({ new: 1, existing: 2, possible: 1, decide: 2, unmatchedClasses: 1, unmatchedRows: 1 });
  });

  it("shows a teacher's other classes as unmatched, not as someone else's roster", async () => {
    const r = await as(db, actors.teacher).rosterSchoolReview([{ name: "Dev Patel", className: "8-A" }, { name: "Neel Rao", className: "7-B" }]);
    expect(r.classes.map((c) => c.classId)).toEqual(["c7b"]);
    expect(r.unmatched).toEqual([{ className: "8-A", rows: [], count: 1 }]);
  });

  it("never moves or duplicates a student listed under a new class", async () => {
    const res = await Admin().rosterCommit("c8a", [{ name: "Riya Sharma", guardianPhone: "9876543210", decision: "new" }]);
    expect(res).toMatchObject({ created: 0, blocked: 1 });
    expect(await db.query.students.findFirst({ where: eq(t.students.id, "s1") })).toMatchObject({ classId: "c7b" });
  });

  it("links siblings to one guardian, and a repeat import adds nothing", async () => {
    const rows = (cls: string) => [{ name: `Isha Menon ${cls}`, guardianName: "Mrs Menon", guardianPhone: "9123456780", decision: "new" as const }];
    const req = { classes: [{ classId: "c7b", rows: rows("7") }, { classId: "c8a", rows: rows("8") }] };
    const [a, b] = await Promise.all([Admin().rosterSchoolCommit(req), Admin().rosterSchoolCommit(req)]);
    const created = [...a.classes, ...b.classes].reduce((n, c) => n + (c.ok ? c.created : 0), 0);
    expect(created).toBe(2);
    const guardians = await db.select().from(t.users).where(and(eq(t.users.schoolId, "A"), eq(t.users.phone, "9123456780")));
    expect(guardians).toHaveLength(1);
    const links = await db.select().from(t.studentGuardians).where(eq(t.studentGuardians.guardianId, guardians[0]!.id));
    expect(links).toHaveLength(2);
  });

  it("names a class that failed in the receipt and still applies the others", async () => {
    const r = await as(db, actors.teacher).rosterSchoolCommit({ classes: [
      { classId: "c7b", rows: [{ name: "Tara Bose", decision: "new" }] },
      { classId: "c8a", rows: [{ name: "Om Nair", decision: "new" }] },
    ] });
    expect(r.classes).toEqual([
      { classId: "c7b", className: "7-B", ok: true, created: 1, skipped: 0, merged: 0, blocked: 0 },
      { classId: "c8a", className: null, ok: false, error: "You can't import to this class." },
    ]);
  });
});
