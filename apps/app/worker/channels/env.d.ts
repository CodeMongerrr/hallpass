// Secrets from .dev.vars locally, `wrangler secret put` when deployed. Merged into the generated Env.
interface Env {
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  TELEGRAM_BOT_USERNAME: string;
  OPS_TOKEN?: string; // bearer for /ops/run (demo trigger, scripts)
}
