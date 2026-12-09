// What runs on the clock, once per minute: the reconciler, doubt replies and lesson prompts every minute, the rest on quarter hours.
// Called by the Ticker Durable Object's alarm (deployed) and by scheduled() (local dev cron, if any).
import { db as makeDb } from "@hallpass/db";
import { purgeIdempotency } from "../api/repo";
import { syncAllGuilds } from "../channels/discord-guild";
import { gatewayOn } from "../channels/discord-gateway";
import { announceRecent } from "../channels/announce";
import { doubtReplies } from "./doubt-replies";
import { familyDigests } from "./family-digest";
import { insightBatch } from "./insights";
import { lessonPrompts } from "./lesson-prompt";
import { reconcile } from "./reconcile";
import { briefings } from "./briefing";
import { expireCheckins, reminderSweep } from "./reminders";

export const MINUTE = 60_000;
export const QUARTER = 15 * MINUTE;

// Runs the jobs for minute `now` and waits for all of them. A job's error is logged, never thrown, so one job can't
// stop the others or the clock. Returns the names of the jobs it started.
export async function runTick(env: Env, now: number, quarter: boolean): Promise<string[]> {
  const jobs: [string, () => Promise<unknown>][] = [["reconcile", () => reconcile(env, now)], ["doubt_replies", () => doubtReplies(env, now)], ["announce", () => announceRecent(env, now)], ["lesson_prompt", () => lessonPrompts(env, now)]];
  if (quarter) jobs.push(
    ["reminders", () => reminderSweep(env, now)],
    ["briefing", () => briefings(env, now)],
    ["checkins", () => expireCheckins(env, now)],
    ["discord_roles", () => syncAllGuilds(env)],
    ["idempotency_purge", () => purgeIdempotency(makeDb(env.DB), new Date(now))],
    ["insights", () => insightBatch(env, now)],
    ["family_digests", () => familyDigests(env, now)],
    ...(gatewayOn(env) ? [["discord_gateway", () => env.DISCORD_GW.get(env.DISCORD_GW.idFromName("main")).ensure()] as [string, () => Promise<unknown>]] : []),
  );
  const results = await Promise.allSettled(jobs.map(([, run]) => run()));
  results.forEach((r, i) => { if (r.status === "rejected") console.error(JSON.stringify({ at: "tick", job: jobs[i]![0], minute: new Date(now).toISOString(), error: String(r.reason).slice(0, 200) })); });
  return jobs.map(([name]) => name);
}
