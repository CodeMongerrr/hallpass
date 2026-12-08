// Migrations regress on a fresh database and on an older seeded copy (#93). In-memory SQLite, same files and split as D1.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyMigrations, migrationFiles } from "../security/harness";

const APP = join(__dirname, "../../apps/app");
const seedSql = () => readFileSync(join(APP, "seed.sql"), "utf8");
const OLDER_SEED = readFileSync(join(__dirname, "../fixtures/older-seed-0010.sql"), "utf8");
const OLDER_SEED_SCHEMA = 11; // the fixture was written when 0000..0010 were the whole schema

const counts = (db: DatabaseSync) => Object.fromEntries(
  (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[])
    .map(({ name }) => [name, (db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n]));
const fresh = (to?: number) => { const db = new DatabaseSync(":memory:"); applyMigrations(db, 0, to); return db; };

describe("migrations: files and journal", () => {
  it("MIG-1 every migration file is in meta/_journal.json, in the same order (drizzle-kit builds the next one from it)", () => {
    const journal = JSON.parse(readFileSync(join(APP, "migrations/meta/_journal.json"), "utf8")) as { entries: { idx: number; tag: string }[] };
    expect(journal.entries.map((e) => `${e.tag}.sql`), "journal tags vs files in apps/app/migrations").toEqual(migrationFiles());
    expect(journal.entries.map((e) => e.idx)).toEqual(migrationFiles().map((_, i) => i));
  });
});

describe("migrations: fresh database", () => {
  it("MIG-2 all migrations apply to an empty database, and seed.sql loads on top and re-runs to the same state", () => {
    const db = fresh();
    db.exec(seedSql());
    const once = counts(db);
    expect(once.users, "seed.sql created no users").toBeGreaterThan(0);
    db.exec(seedSql());
    expect(counts(db), "seed.sql is meant to be re-runnable (demo reset replays it)").toEqual(once);
  });
});

describe("migrations: older seeded copy", () => {
  it("MIG-3 the 0010-era demo seed survives every later migration, then today's seed.sql converges it", () => {
    const db = fresh(OLDER_SEED_SCHEMA);
    db.exec(OLDER_SEED);
    const before = counts(db);
    const people = db.prepare(`SELECT id, email, role FROM users ORDER BY id`).all();
    applyMigrations(db, OLDER_SEED_SCHEMA);
    const after = counts(db);
    for (const [table, n] of Object.entries(before)) expect(after[table], `rows in ${table} after migrating the older seed`).toBe(n);
    expect(db.prepare(`SELECT id, email, role FROM users ORDER BY id`).all(), "user rows changed during migration").toEqual(people);

    db.exec(seedSql()); // the "Converge an older seed" block in seed.sql runs against real old rows here
    const converged = counts(db);
    db.exec(seedSql());
    expect(counts(db), "today's seed.sql over an older copy is not stable on a second run").toEqual(converged);
    expect(db.prepare(`SELECT count(*) AS n FROM users WHERE email = 'rao@hallpass.test'`).get(), "seeded teacher login missing").toEqual({ n: 1 });
  });

  it.each(migrationFiles().slice(1).map((f, i) => [f, i + 1] as const))("MIG-4 rows written before %s survive it and every migration after", (_file, cut) => {
    const db = fresh(cut);
    const now = Date.now();
    db.prepare(`INSERT INTO schools (id, name, timezone, created_at) VALUES ('s1', 'Old School', 'Asia/Kolkata', ?)`).run(now);
    db.exec(`INSERT INTO grades (id, school_id, name) VALUES ('g1', 's1', 'Grade 7');
      INSERT INTO classes (id, school_id, grade_id, name, join_code) VALUES ('c1', 's1', 'g1', '7-B', 'OLD7B');`);
    db.prepare(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES ('u1', 's1', 'student', 'Test Student', 'en', ?)`).run(now);
    db.exec(`INSERT INTO students (id, school_id, class_id, user_id, name, roster_key) VALUES ('st1', 's1', 'c1', 'u1', 'Test Student', 'test student|c1|');`);
    applyMigrations(db, cut);
    expect(db.prepare(`SELECT s.name, c.name AS cls, u.role FROM students s JOIN classes c ON c.id = s.class_id JOIN users u ON u.id = s.user_id`).all())
      .toEqual([{ name: "Test Student", cls: "7-B", role: "student" }]);
  });
});
