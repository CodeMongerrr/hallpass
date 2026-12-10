// Test persona switch (Backend's /as): a chat identity acts as persona_user_id while ENVIRONMENT is dev or staging.
// Every lookup from a chat account to a Hallpass user, and back, goes through this column expression.
// Outside dev the persona column is ignored, so a stale value can never widen access in production.
// Personas only: dev and staging (exact values). Ops access has its own dev-only check in index.ts.
export const personaOn = (env: Env) => ["dev", "staging"].includes((env as { ENVIRONMENT?: string }).ENVIRONMENT ?? "");
export const actsAs = (env: Env, alias = "ci") => (personaOn(env) ? `COALESCE(${alias}.persona_user_id, ${alias}.user_id)` : `${alias}.user_id`);

// The one account a person's private messages go to: the one they chose with /channels, else Telegram, then
// WhatsApp, then Discord. A SQL condition on a channel_identities row, so every sender picks the same account.
export const personal = (env: Env, alias = "ci") => `${alias}.rowid = (SELECT p.rowid FROM channel_identities p WHERE ${actsAs(env, "p")} = ${actsAs(env, alias)}
  AND p.school_id = ${alias}.school_id ORDER BY p.preferred DESC, CASE p.channel WHEN 'telegram' THEN 0 WHEN 'whatsapp' THEN 1 ELSE 2 END LIMIT 1)`;
// Where to send: the outbox channel and chat. A Discord person is reached through a DM channel. id: the raw account id.
export type Dest = { channel: string; chatId: string; id: string };
export const dest = (r: { channel: string; id: string }): Dest => ({ channel: r.channel, chatId: r.channel === "discord" ? `dm:${r.id}` : r.id, id: r.id });
