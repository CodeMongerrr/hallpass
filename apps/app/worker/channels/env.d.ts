// Secrets from .dev.vars locally, `wrangler secret put` when deployed. Merged into the generated Env.
interface Env {
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  TELEGRAM_BOT_USERNAME: string;
  OPS_TOKEN?: string;
  WHATSAPP_TOKEN?: string; // Cloud API access token
  WHATSAPP_PHONE_NUMBER_ID?: string; // the sending number's id (not the phone number)
  WHATSAPP_PHONE_NUMBER?: string; // visible E.164 phone number for wa.me invite links (e.g. +15550001111)
  WHATSAPP_APP_SECRET?: string; // signs webhook POSTs (X-Hub-Signature-256)
  WHATSAPP_VERIFY_TOKEN?: string; // our string for Meta's webhook GET handshake
  WHATSAPP_TEMPLATE?: string; // approved utility template, one body parameter: used after the 24 h window
  WHATSAPP_TEMPLATE_LANG?: string; // its language code, default "en"
  DISCORD_GATEWAY?: string; // "on" runs the Discord Gateway connection (chat messages, instant role checks)
  ENVIRONMENT?: string; // "dev" enables /as personas
  OPENROUTER_API_KEY?: string;
  MODEL_FAST?: string;
  MODEL_SMART?: string;
  AI_GATEWAY_URL?: string; // bearer for /ops/run (demo trigger, scripts)
}
