/// <reference types="node" />
// Test helper: a real local D1 (Miniflare) with every migration applied, plus a two-school fixture.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { db as makeDb, schema as t, type DB } from "@hallpass/db";
import type { Actor } from "@hallpass/core";
import { repo, type RepoCtx } from "./repo";

const MIGRATIONS = fileURLToPath(new URL("../../migrations/", import.meta.url));

export async function testDb() {
  const mf = new Miniflare({
    workers: [{
      config: {
        name: "test", compatibilityDate: "2026-11-01",
        manifest: { mainModule: "index.mjs", modules: { "index.mjs": { type: "esm", contents: "export default {}" } } },
        env: { DB: { type: "d1", id: "test-db" }, FILES: { type: "r2", name: "test-files" } },
      },
    }],
  } as never); // shortcut: Miniflare 5 beta option types churn; the runtime validates the shape
  const d1 = await mf.getD1Database("DB");
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    for (const stmt of readFileSync(join(MIGRATIONS, f), "utf8").split("--> statement-breakpoint")) if (stmt.trim()) await d1.prepare(stmt).run();
  }
  return { mf, d1, db: makeDb(d1 as unknown as D1Database), files: (await mf.getR2Bucket("FILES")) as unknown as R2Bucket };
}

// Loads apps/app/seed.sql statement by statement (statements end with ";" at a line end).
export async function loadSeed(d1: { prepare(q: string): { run(): Promise<unknown> } }) {
  const seed = readFileSync(fileURLToPath(new URL("../../seed.sql", import.meta.url)), "utf8");
  for (const stmt of seed.split(/;\s*\n/)) if (stmt.replace(/--.*$/gm, "").trim()) await d1.prepare(stmt).run();
}

// School A: classes 7-B and 8-A, teacher tA (7-B), teacher tA2 (8-A), students s1, s2 in 7-B and s3 in 8-A,
// guardian gA of s1 (opted in). School B: one class, teacher tB, student sB.
export async function fixture(db: DB) {
  await db.batch([
    db.insert(t.schools).values([{ id: "A", name: "School A" }, { id: "B", name: "School B" }]),
    db.insert(t.grades).values([{ id: "gA7", schoolId: "A", name: "Grade 7" }, { id: "gA8", schoolId: "A", name: "Grade 8" }, { id: "gB7", schoolId: "B", name: "Grade 7" }]),
    db.insert(t.classes).values([
      { id: "c7b", schoolId: "A", gradeId: "gA7", name: "7-B", joinCode: "J7B" },
      { id: "c8a", schoolId: "A", gradeId: "gA8", name: "8-A", joinCode: "J8A" },
      { id: "cB", schoolId: "B", gradeId: "gB7", name: "7-B", joinCode: "JB7" },
    ]),
    db.insert(t.users).values([
      { id: "admA", schoolId: "A", role: "admin", name: "Admin A", email: "admin@a.test" },
      { id: "tA", schoolId: "A", role: "teacher", name: "Ms Rao", email: "rao@a.test" },
      { id: "tA2", schoolId: "A", role: "teacher", name: "Mr Das", email: "das@a.test" },
      { id: "tA3", schoolId: "A", role: "teacher", name: "Ms Iyer", email: "iyer@a.test" },
      { id: "u1", schoolId: "A", role: "student", name: "Riya" },
      { id: "u3", schoolId: "A", role: "student", name: "Kabir" },
      { id: "gA", schoolId: "A", role: "guardian", name: "Riya's parent", phone: "9876543210" },
      { id: "tB", schoolId: "B", role: "teacher", name: "Ms B", email: "b@b.test" },
      { id: "crd7", schoolId: "A", role: "coordinator", name: "Coordinator Seven" },
      { id: "crd8", schoolId: "A", role: "coordinator", name: "Coordinator Eight" },
    ]),
    db.insert(t.teacherClasses).values([
      { schoolId: "A", teacherId: "tA", classId: "c7b", subject: "Maths" },
      { schoolId: "A", teacherId: "tA2", classId: "c8a", subject: "Science" },
      { schoolId: "A", teacherId: "tA3", classId: "c8a", subject: "Maths" },
      { schoolId: "B", teacherId: "tB", classId: "cB", subject: "Maths" },
    ]),
    db.insert(t.students).values([
      { id: "s1", schoolId: "A", classId: "c7b", userId: "u1", name: "Riya Sharma", rosterKey: "riya sharma|c7b|9876543210" },
      { id: "s2", schoolId: "A", classId: "c7b", name: "Aarav Shah", rosterKey: "aarav shah|c7b|" },
      { id: "s3", schoolId: "A", classId: "c8a", userId: "u3", name: "Kabir Rao", rosterKey: "kabir rao|c8a|" },
      { id: "sB", schoolId: "B", classId: "cB", name: "Other Kid", rosterKey: "other kid|cB|" },
    ]),
    db.insert(t.studentGuardians).values({ schoolId: "A", studentId: "s1", guardianId: "gA", optedInAt: new Date() }),
    db.insert(t.coordinatorScopes).values([{ schoolId: "A", userId: "crd7", gradeId: "gA7" }, { schoolId: "A", userId: "crd8", gradeId: "gA8" }]),
  ]);
}

export const actors = {
  admin: { userId: "admA", schoolId: "A", role: "admin" } as Actor,
  teacher: { userId: "tA", schoolId: "A", role: "teacher", classIds: ["c7b"] } as Actor,
  teacher8a: { userId: "tA2", schoolId: "A", role: "teacher", classIds: ["c8a"] } as Actor,
  student: { userId: "u1", schoolId: "A", role: "student", studentId: "s1", classIds: ["c7b"] } as Actor,
  student8a: { userId: "u3", schoolId: "A", role: "student", studentId: "s3", classIds: ["c8a"] } as Actor,
  guardian: { userId: "gA", schoolId: "A", role: "guardian", childIds: ["s1"] } as Actor,
  teacherB: { userId: "tB", schoolId: "B", role: "teacher", classIds: ["cB"] } as Actor,
  coord7: { userId: "crd7", schoolId: "A", role: "coordinator", classIds: ["c7b"], teacherIds: ["tA"] } as Actor,
  coord8: { userId: "crd8", schoolId: "A", role: "coordinator", classIds: ["c8a"], teacherIds: ["tA2", "tA3"] } as Actor,
};

export const as = (db: DB, actor: Actor, extra: Partial<RepoCtx> = {}) => repo(db, actor, { correlationId: "corr-test", ...extra });
