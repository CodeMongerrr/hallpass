// Owner: Backend. Plugs Backend into the channel pipeline's seams (channels/deps.ts).
// worker/index.ts imports this once: `import "./api/wire";`
import { ValidationError } from "@hallpass/core";
import { db as makeDb } from "@hallpass/db";
import { deps } from "../channels/deps";
import { makeAuth } from "./auth";
import { handleIntent, chatRepo } from "./intents";
import { loadActor, normName, proposalApprover, switchPersona } from "./repo";

deps.handle = (ctx, r) => handleIntent(ctx, r);

// `/as <persona>`; refuses and audits unless ENVIRONMENT=dev.
deps.switchPersona = (env, a) => switchPersona(makeDb(env.DB), env as { ENVIRONMENT?: string }, a);

deps.session = async (req, env) => {
  const s = await makeAuth(env).api.getSession({ headers: req.headers });
  const a = s ? await loadActor(makeDb(env.DB), s.user.id) : null;
  return a ? { userId: a.userId, schoolId: a.schoolId, role: a.role } : null;
};

type Brief = { title?: F<string>; classRef?: F<string>; subject?: F<string>; dueAt?: F<string>; instructions?: F<string> };
type F<T> = { value: T | null };
type RosterPayload = { rows: { name: string; class: string; guardianName?: string; guardianPhone?: string; decision?: "new" | "skip" | { mergeInto: string } }[] };

// Applies an approved proposal as the person who approved it. Idempotent on the proposal id.
deps.commit = async (env, p) => {
  const db = makeDb(env.DB);
  const actor = await loadActor(db, await proposalApprover(db, p.schoolId, p.id));
  if (!actor || actor.schoolId !== p.schoolId) throw new ValidationError("approver_not_found");
  const r = chatRepo(env, db, actor, `proposal:${p.id}`);
  const classId = async (ref: string | null | undefined) => {
    const want = normName((ref ?? "").replace(/^(grade|class|std)\s*/i, ""));
    const c = (await r.listClasses()).find((x) => normName(x.name) === want);
    if (!c) throw new ValidationError("unknown_class", { classRef: ref });
    return c.id;
  };

  if (p.intent === "create_assignment") {
    const b = p.payload as Brief;
    if (!b.title?.value || !b.dueAt?.value) throw new ValidationError("brief_incomplete");
    const a = await r.createAssignment({ classId: await classId(b.classRef?.value), title: b.title.value, subject: b.subject?.value ?? undefined, instructions: b.instructions?.value ?? "", dueAt: b.dueAt.value }, `asg_${p.id}`);
    if (a.state === "draft") await r.transitionAssignment(a.id, "submit");
    if (a.state === "draft" || a.state === "pending_approval") await r.transitionAssignment(a.id, "approve");
    return;
  }
  if (p.intent === "roster_import") {
    // Exact matches are skipped on every run, so a replayed commit adds nothing twice.
    const rows = (p.payload as RosterPayload).rows ?? [];
    for (const cls of new Set(rows.map((x) => x.class))) {
      const cid = await classId(cls);
      const mine = rows.filter((x) => x.class === cls);
      const preview = await r.rosterPreview(cid, mine);
      const undecided = preview.filter((x, i) => x.match === "near" && !mine[i]!.decision);
      if (undecided.length) throw new ValidationError("near_matches_need_review", { rows: undecided.length });
      await r.rosterCommit(cid, preview.map((x, i) => ({ ...x, decision: x.match === "exact" ? "skip" : (mine[i]!.decision ?? "new") })));
    }
    return;
  }
  throw new ValidationError("no_committer_for_intent", { intent: p.intent });
};

