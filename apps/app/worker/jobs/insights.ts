// Quarter-hourly: refresh each assignment's classroom understanding (AI's assignmentInsight) when its evidence has
// moved enough to matter: 3 or more new items since the last insight, or any change after 24 h. Schools run one at a
// time, each under a daily spend ceiling for this task, at most a few assignments per school per run. Evidence comes
// from Backend's repo, read as the assignment's own teacher, so the same access rules apply as on the web.
import { assignmentChain, modelFallbackStmt } from "../api/chain";
import { ModelNotConfigured } from "@hallpass/core";
import { db as makeDb, type DB } from "@hallpass/db";
import { createHarness, d1InsightCache, d1RunSink, evidenceHash, insightFacts, insightInputFromEvidence, type Harness } from "@hallpass/ai";
import { loadActor } from "../api/repo";
import { chatRepo } from "../api/intents";
import type { EvidenceItem } from "../api/types";
import { localClock } from "./reminders";

export const INSIGHT_DAILY_CEILING_USD = 0.5; // per school, this task only
export const MIN_NEW_EVIDENCE = 3;
const REFRESH_MS = 24 * 3_600_000;
const PER_SCHOOL = 5; // per run: a busy school waits for the next quarter, it never starves the others
const ACTIVE_MS = 14 * 24 * 3_600_000; // assignments due within the last two weeks, or later

export type InsightRun = { refreshed: number; skipped: number; overBudget: string[] };

export async function insightBatch(env: Env, now = Date.now(), h?: Harness): Promise<InsightRun> {
  const db = makeDb(env.DB);
  const harness = h ?? createHarness(env, { sink: d1RunSink(db) });
  const out: InsightRun = { refreshed: 0, skipped: 0, overBudget: [] };
  const schools = (await env.DB.prepare(`SELECT id, timezone FROM schools ORDER BY id`).all<{ id: string; timezone: string }>()).results;
  for (const s of schools) {
    try { await school(env, db, harness, s, now, out); }
    catch (err) {
      if (err instanceof ModelNotConfigured && err.detail?.reason === "daily_cap") { out.overBudget.push(s.id); continue; } // this school only
      if (err instanceof ModelNotConfigured) return out; // no model key: nothing will work this run
      console.error(JSON.stringify({ at: "insights", schoolId: s.id, error: String((err as Error)?.message).slice(0, 200) }));
    }
  }
  return out;
}

async function school(env: Env, db: DB, harness: Harness, s: { id: string; timezone: string }, now: number, out: InsightRun) {
  const asg = (await env.DB.prepare(
    `SELECT a.id, a.title, a.class_id AS classId, a.created_by AS teacherId, i.evidence_hash AS hash, i.evidence_count AS count, i.generated_at AS generatedAt
     FROM assignments a LEFT JOIN assignment_insights i ON i.assignment_id = a.id AND i.school_id = a.school_id
     WHERE a.school_id = ? AND a.state = 'published' AND a.due_at > ? ORDER BY coalesce(i.generated_at, 0), a.id`,
  ).bind(s.id, now - ACTIVE_MS).all<{ id: string; title: string; classId: string; teacherId: string; hash: string | null; count: number | null; generatedAt: number | null }>()).results;
  const midnight = now - localClock(now, s.timezone).minutes * 60_000 - (now % 60_000);
  let done = 0;
  for (const a of asg) {
    if (done >= PER_SCHOOL) break;
    const actor = await loadActor(db, a.teacherId);
    if (!actor || actor.schoolId !== s.id) { out.skipped++; continue; }
    const r = chatRepo(env, db, actor, `insight:${a.id}`);
    let items: EvidenceItem[];
    try { items = (await r.assignmentEvidence(a.id)).items; } catch { out.skipped++; continue; } // teacher moved off the class
    const roster = (await env.DB.prepare(`SELECT id, name FROM students WHERE school_id = ? AND class_id = ?`).bind(s.id, a.classId).all<{ id: string; name: string }>()).results;
    // the same input (and so the same hash) Backend uses for "stale": one function, packages/ai
    const input = insightInputFromEvidence({ assignmentId: a.id, schoolId: s.id, assignmentTitle: a.title, students: roster, items });
    if (!due(await evidenceHash(input), insightFacts(input).facts.items.length, a, now)) { out.skipped++; continue; }
    const spent = await env.DB.prepare(`SELECT coalesce(sum(cost_usd), 0) AS usd FROM ai_runs WHERE school_id = ? AND task = 'assignment_insight' AND at >= ?`)
      .bind(s.id, midnight).first<{ usd: number }>();
    if (!(Number(spent?.usd) < INSIGHT_DAILY_CEILING_USD)) { out.overBudget.push(s.id); return; } // fails closed
    try { await harness.assignmentInsight(input, { correlationId: `insight:${a.id}`, cache: d1InsightCache(db) }); }
    catch (err) {
      if (err instanceof ModelNotConfigured) throw err; // no key or over the cap: the caller stops this school or the run
      // The last good summary stays on the page; Activity says this refresh failed. The next tick tries again.
      await modelFallbackStmt(env, { schoolId: s.id, correlationId: await assignmentChain(env, s.id, a.id), task: "insight", outcome: "failed", resourceKind: "assignment", resourceId: a.id }).run().catch(() => {});
      out.skipped++; continue;
    }
    out.refreshed++; done++;
  }
}

// Worth a model call: evidence changed, and either enough new items or the last insight is a day old.
// No insight yet: wait for 3 items, one stray doubt is not a pattern.
function due(hash: string, count: number, a: { hash: string | null; count: number | null; generatedAt: number | null }, now: number) {
  if (a.hash === hash) return false;
  if (a.generatedAt === null) return count >= MIN_NEW_EVIDENCE;
  return count - (a.count ?? 0) >= MIN_NEW_EVIDENCE || now - a.generatedAt >= REFRESH_MS;
}
