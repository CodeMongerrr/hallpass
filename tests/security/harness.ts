// Test double for the Worker env: D1 on node:sqlite with the real migrations, recording queues, a Map for R2,
// and a fake Telegram Bot API on global fetch. Lets the suite drive the real gateway and consumers in Node.
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";

const MIGRATIONS = join(__dirname, "../../apps/app/migrations");
const norm = (p: unknown[]) => p.map((x) => (x === undefined ? null : typeof x === "boolean" ? Number(x) : x)) as (string | number | null)[];

export function d1(db: DatabaseSync) {
  const stmt = (sql: string, params: unknown[] = []): any => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    all: async () => ({ results: db.prepare(sql).all(...norm(params)), success: true, meta: {} }),
    first: async (col?: string) => { const r = (db.prepare(sql).all(...norm(params))[0] ?? null) as any; return col && r ? r[col] : r; },
    runSync: () => { const r = db.prepare(sql).run(...norm(params)); return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
    run: async () => stmt(sql, params).runSync(),
    // Rows as arrays, like D1. node:sqlite only returns objects, which drop a repeated column name (a join selecting
    // work_items.state and assignments.state): wrapped as a subquery, SQLite renames the repeats ("state:1").
    raw: async () => {
      const st = db.prepare(sql);
      const names = st.columns().map((c) => c.name);
      const wrap = new Set(names).size !== names.length && /^\s*(select|with)\b/i.test(sql);
      return (wrap ? db.prepare(`SELECT * FROM (${sql})`) : st).all(...norm(params)).map((r) => Object.values(r as object));
    },
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (stmts: any[]) => {
      db.exec("BEGIN");
      // no await inside: like D1, a batch is one atomic unit, so concurrent batches cannot interleave
      try { const out = stmts.map((s) => s.runSync()); db.exec("COMMIT"); return out; }
      catch (e) { db.exec("ROLLBACK"); throw e; }
    },
    exec: async (sql: string) => db.exec(sql),
  };
}

export type Sent = { body: any; delaySeconds?: number };
const queue = (log: Sent[]) => ({
  send: async (body: unknown, o?: { delaySeconds?: number }) => { log.push({ body, delaySeconds: o?.delaySeconds }); },
  sendBatch: async (msgs: { body: unknown }[]) => { for (const m of msgs) log.push({ body: m.body }); },
});
export const migrationFiles = () => readdirSync(MIGRATIONS).filter((x) => x.endsWith(".sql")).sort();
// Applies migration files [from, to) in order, the way the test builders always have; the cut lets a test stop at an older schema.
export function applyMigrations(sqlite: DatabaseSync, from = 0, to = Infinity) {
  for (const f of migrationFiles().slice(from, to))
    for (const s of readFileSync(join(MIGRATIONS, f), "utf8").split("--> statement-breakpoint")) if (s.trim()) sqlite.exec(s);
}
export function makeEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  const inbound: Sent[] = [], outbox: Sent[] = [], files = new Map<string, Uint8Array>(), broadcasts: { school: string; event: unknown }[] = [];
  const env: any = {
    DB: d1(sqlite),
    INBOUND: queue(inbound), OUTBOX: queue(outbox),
    FILES: {
      head: async (k: string) => (files.has(k) ? {} : null),
      put: async (k: string, v: Uint8Array | ArrayBuffer | string) => { files.set(k, typeof v === "string" ? new TextEncoder().encode(v) : new Uint8Array(v as ArrayBuffer)); },
      get: async (k: string) => { const v = files.get(k); return v ? { arrayBuffer: async () => v.slice().buffer, text: async () => new TextDecoder().decode(v) } : null; },
    },
    SCHOOL_LIVE: { idFromName: (n: string) => n, get: (id: string) => ({ broadcast: async (event: unknown) => { broadcasts.push({ school: id, event }); }, fetch: async (r: Request) => new Response(JSON.parse(r.headers.get("X-Hallpass-Scope") ?? "{}").userId ?? null), closeUser: async (u: string) => { closedUsers.push({ school: id, userId: u }); return 1; } }) },
    PARSE_DOC: { get: async (id: string) => ({ sendEvent: async (ev: unknown) => { workflowEvents.push({ id, ev }); } }) },
    TELEGRAM_BOT_TOKEN: "123:TEST", TELEGRAM_WEBHOOK_SECRET: "s3cret-webhook-token", TELEGRAM_BOT_USERNAME: "hallpass_aibot", OPS_TOKEN: "ops-token",
  };
  const workflowEvents: { id: string; ev: unknown }[] = [];
  const closedUsers: { school: string; userId: string }[] = [];
  const sql = (q: string, ...p: unknown[]) => sqlite.prepare(q).all(...norm(p)) as any[];
  return { env: env as Env, sqlite, sql, inbound, outbox, files, broadcasts, workflowEvents, closedUsers };
}

// Fake Bot API. Each call is recorded; `respond` decides the answer per method.
export function fakeTelegram(respond: (method: string, body: any) => { status?: number; json?: unknown; bytes?: Uint8Array } | undefined = () => undefined) {
  const calls: { method: string; body: any }[] = [];
  let nextId = 1000;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const isFile = url.includes("/file/bot");
    const method = isFile ? "download" : url.split("/").pop()!;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ method, body });
    const r = respond(method, body);
    if (r?.bytes) return new Response(r.bytes as unknown as BodyInit);
    if (r) return new Response(JSON.stringify(r.json), { status: r.status ?? 200 });
    if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: nextId++ } });
    if (method === "getChatMember") return Response.json({ ok: true, result: { status: "administrator" } });
    if (method === "getChat") return Response.json({ ok: true, result: { is_forum: true } });
    return Response.json({ ok: true, result: true });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, sends: () => calls.filter((c) => c.method === "sendMessage") };
}

// Two schools, one class each, a teacher, a linked student (Telegram 501 / 601), and a group bound to each class.
export function seed(sql: (q: string, ...p: unknown[]) => unknown) {
  const now = Date.now();
  for (const s of ["A", "B"]) {
    sql(`INSERT INTO schools (id, name, timezone, created_at) VALUES (?, ?, 'Asia/Kolkata', ?)`, `sch${s}`, `School ${s}`, now);
    sql(`INSERT INTO grades (id, school_id, name) VALUES (?, ?, 'Grade 7')`, `gr${s}`, `sch${s}`);
    sql(`INSERT INTO classes (id, school_id, grade_id, name, join_code) VALUES (?, ?, ?, ?, ?)`, `cls${s}`, `sch${s}`, `gr${s}`, `7-${s}`, `JOIN${s}`);
    sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES (?, ?, 'teacher', ?, 'en', ?)`, `tch${s}`, `sch${s}`, `Teacher ${s}`, now);
    sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES (?, ?, 'admin', ?, 'en', ?)`, `adm${s}`, `sch${s}`, `Admin ${s}`, now);
    sql(`INSERT INTO teacher_classes (school_id, teacher_id, class_id) VALUES (?, ?, ?)`, `sch${s}`, `tch${s}`, `cls${s}`);
    sql(`INSERT INTO users (id, school_id, role, name, locale, created_at) VALUES (?, ?, 'student', ?, 'en', ?)`, `usr${s}`, `sch${s}`, `Riya ${s}`, now);
    sql(`INSERT INTO students (id, school_id, class_id, user_id, name, roster_key) VALUES (?, ?, ?, ?, ?, ?)`, `stu${s}`, `sch${s}`, `cls${s}`, `usr${s}`, `Riya ${s}`, `riya-${s}`);
    const tgBase = s === "A" ? 500 : 600;
    sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', ?, ?, ?, ?)`, String(tgBase + 1), `usr${s}`, `sch${s}`, now);
    sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', ?, ?, ?, ?)`, String(tgBase + 2), `tch${s}`, `sch${s}`, now);
    sql(`INSERT INTO channel_identities (channel, channel_user_id, user_id, school_id, created_at) VALUES ('telegram', ?, ?, ?, ?)`, String(tgBase + 3), `adm${s}`, `sch${s}`, now);
    sql(`INSERT INTO class_chats (channel, chat_id, school_id, class_id, is_forum, linked_by, created_at) VALUES ('telegram', ?, ?, ?, 1, ?, ?)`, s === "A" ? "-1001" : "-1002", `sch${s}`, `cls${s}`, `tch${s}`, now);
  }
}

let upd = 1;
export const msgUpdate = (o: { from: number; chat: number; type?: string; text?: string; id?: number; extra?: object }) => ({
  update_id: upd++,
  message: {
    message_id: o.id ?? upd, date: 1, from: { id: o.from, is_bot: false, first_name: "Test" },
    chat: { id: o.chat, type: o.type ?? (o.chat < 0 ? "supergroup" : "private") },
    ...(o.text !== undefined ? { text: o.text } : {}),
    ...(o.text?.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: o.text.split(" ")[0]!.length }] } : {}),
    ...o.extra,
  },
});

export const post = (update: unknown, secret = "s3cret-webhook-token") =>
  new Request("https://x/webhooks/telegram", { method: "POST", headers: secret ? { "X-Telegram-Bot-Api-Secret-Token": secret } : {}, body: JSON.stringify(update) });

export const queueMsg = <T>(body: T, attempts = 1) => {
  const m = { body, attempts, acked: false, retried: undefined as undefined | { delaySeconds?: number }, ack() { m.acked = true; }, retry(o?: { delaySeconds?: number }) { m.retried = o ?? {}; } };
  return m;
};
