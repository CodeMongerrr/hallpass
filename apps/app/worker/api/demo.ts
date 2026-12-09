// Owner: Backend. Puts the demo school back to the seed, for demos on dev and staging only.
import { AuthError, ForbiddenError } from "@hallpass/core";
import { safeEqual } from "@hallpass/channels";
import seedSql from "../../seed.sql?raw";

const DEMO = "sch_demo";
// The seed's password hash ("hallpass-demo"); staging accounts carry a rotated one instead.
const SEED_HASH = "e94e68db4ec55839a7caeb6a29e486fa:033001b2f84e121bca779a386775d7e6d43a6c408759a108c73904bb2d53658f4b214c1d5d06c0749e3ea98fe9c63f5cb025dd326b209a51c3f321efd4b51624";

export const demoResetAllowed = (env: { ENVIRONMENT?: string }) => env.ENVIRONMENT === "dev" || env.ENVIRONMENT === "staging";

// POST /ops/demo/reset: ops token only, and only where test personas are allowed.
export async function demoReset(req: Request, env: Env & { ENVIRONMENT?: string; OPS_TOKEN?: string }, correlationId: string) {
  if (!demoResetAllowed(env)) throw new ForbiddenError("not_in_this_environment");
  const bearer = req.headers.get("authorization")?.replace(/^Bearer /, "");
  if (!bearer || !env.OPS_TOKEN || !(await safeEqual(bearer, env.OPS_TOKEN))) throw new AuthError("ops_token_required");
  return resetDemoSchool(env.DB, correlationId);
}

// One D1 batch, so a failure changes nothing. It clears the demo school's working data, replays seed.sql, and keeps
// what belongs to real people: their users rows, chat links (channel_identities, class_chats) and the audit log.
// Operational tables are left alone (inbound_messages, outbox, job_runs, discord_guilds, idempotency_keys): deleting
// in-flight rows would lose messages. reminder_decisions loses only the seeded work items' rows.
// Any demo account still on the public seed password gets the admin's current hash, so staging stays rotated.
export async function resetDemoSchool(d1: D1Database, correlationId: string) {
  const inDemo = (table: string) => d1.prepare(`DELETE FROM ${table} WHERE school_id = ?`).bind(DEMO);
  const clear = [
    d1.prepare(`DELETE FROM assignment_targets WHERE assignment_id IN (SELECT id FROM assignments WHERE school_id = ?)`).bind(DEMO),
    d1.prepare(`DELETE FROM student_group_members WHERE group_id IN (SELECT id FROM student_groups WHERE school_id = ?)`).bind(DEMO),
    ...["feedback", "submissions", "work_items", "assignments", "student_groups", "cover_requests", "teacher_checkins", "timetable_slots",
      "student_guardians", "teacher_classes", "coordinator_scopes", "students", "invites", "attendance", "doubt_messages", "doubts", "doubt_groups", "lessons", "assignment_insights", "briefs"].map(inDemo),
    // Seeded work items keep their ids (wi_*), so their reminder decisions are cleared too, or a same-day re-run
    // of the demo would find every reminder already decided. Never any other row.
    d1.prepare(`DELETE FROM reminder_decisions WHERE school_id = ? AND substr(work_item_id, 1, 3) = 'wi_'`).bind(DEMO),
  ];
  const seed = seedSql.split(/;\s*\n/).filter((x) => x.replace(/--.*$/gm, "").trim()).map((x) => d1.prepare(x));
  const after = [
    d1.prepare(`UPDATE auth_account SET password = (SELECT password FROM auth_account WHERE userId = 'usr_admin')
      WHERE password = ? AND userId IN (SELECT id FROM users WHERE school_id = ?)`).bind(SEED_HASH, DEMO),
    d1.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at)
      VALUES (?, ?, ?, NULL, 'system', 'demo.reset', 'school', ?, 'ok', NULL, ?)`).bind(crypto.randomUUID(), DEMO, correlationId, DEMO, Date.now()),
  ];
  await d1.batch([...clear, ...seed, ...after]);
  return { ok: true, statements: clear.length + seed.length + after.length };
}
