// Dev-only persona switch (Backend's /as): a chat identity acts as persona_user_id while ENVIRONMENT=dev.
// Every lookup from a chat account to a Hallpass user, and back, goes through this column expression.
// Outside dev the persona column is ignored, so a stale value can never widen access in production.
export const personaOn = (env: Env) => (env as { ENVIRONMENT?: string }).ENVIRONMENT === "dev";
export const actsAs = (env: Env, alias = "ci") => (personaOn(env) ? `COALESCE(${alias}.persona_user_id, ${alias}.user_id)` : `${alias}.user_id`);
