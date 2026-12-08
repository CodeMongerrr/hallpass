// Secrets from .dev.vars locally, `wrangler secret put` when deployed. Merged into the generated Env.
interface Env {
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  TELEGRAM_BOT_USERNAME: string;
  OPS_TOKEN?: string;
  DISCORD_GATEWAY?: string; // "on" runs the Discord Gateway connection (chat messages, instant role checks)
  ENVIRONMENT?: string; // "dev" enables /as personas
  OPENROUTER_API_KEY?: string;
  MODEL_FAST?: string;
  MODEL_SMART?: string;
  AI_GATEWAY_URL?: string; // bearer for /ops/run (demo trigger, scripts)
}
