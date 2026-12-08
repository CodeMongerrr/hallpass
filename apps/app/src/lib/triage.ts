import type { Doubt } from "../mocks/types";

/** The teacher's inbox order. A doubt sits in exactly one bucket, or none once it is old and done. */
export const BUCKETS = {
  new: { title: "New", next: "Read it, then reply or plan it for a lesson." },
  waiting: { title: "Waiting on me", next: "The student added more. Reply, or plan it for a lesson." },
  planned: { title: "Planned for a lesson", next: "Take it in that lesson, then resolve it." },
  answered: { title: "Recently answered", next: "Nothing to do unless the student says they still need help." },
} as const;
export type Bucket = keyof typeof BUCKETS;

const WEEK = 7 * 86_400_000;

export function bucketOf(d: Pick<Doubt, "state" | "messageCount" | "updatedAt">, now = Date.now()): Bucket | null {
  if (d.state === "scheduled") return "planned";
  // One message is the question itself; more means the student followed up or it was reopened.
  if (d.state === "open") return d.messageCount <= 1 ? "new" : "waiting";
  if (d.state === "acknowledged") return "waiting";
  return now - Date.parse(d.updatedAt) < WEEK ? "answered" : null;
}

export function triage<D extends Pick<Doubt, "state" | "messageCount" | "updatedAt">>(doubts: D[], now = Date.now()) {
  const out: Record<Bucket, D[]> = { new: [], waiting: [], planned: [], answered: [] };
  for (const d of doubts) { const b = bucketOf(d, now); if (b) out[b].push(d); }
  // Oldest first where the teacher owes an answer; newest first for what's already answered.
  for (const b of ["new", "waiting", "planned"] as const) out[b].sort((x, y) => x.updatedAt.localeCompare(y.updatedAt));
  out.answered.sort((x, y) => y.updatedAt.localeCompare(x.updatedAt));
  return out;
}
