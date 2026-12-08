// Test persona switch (Backend's /as): a chat identity acts as persona_user_id while ENVIRONMENT is dev or staging.
// Every lookup from a chat account to a Hallpass user, and back, goes through this column expression.
// Outside dev the persona column is ignored, so a stale value can never widen access in production.
// Personas only: dev and staging (exact values). Ops access has its own dev-only check in index.ts.
export const personaOn = (env: Env) => ["dev", "staging"].includes((env as { ENVIRONMENT?: string }).ENVIRONMENT ?? "");
export const actsAs = (env: Env, alias = "ci") => (personaOn(env) ? `COALESCE(${alias}.persona_user_id, ${alias}.user_id)` : `${alias}.user_id`);
