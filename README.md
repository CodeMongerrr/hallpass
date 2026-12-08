# Hallpass

School operations agent for Telegram class groups and one-to-one WhatsApp chats, with a web app for admin, review and dashboards.
Runs on Cloudflare Workers, D1, R2, Queues, Durable Objects, Workflows and Workers AI.

## Run locally

```bash
pnpm install
cp .env.example .env            # fill in TELEGRAM_BOT_TOKEN, OPENROUTER_API_KEY, BETTER_AUTH_SECRET
cp .env apps/app/.dev.vars      # Wrangler reads secrets from .dev.vars
pnpm db:migrate
pnpm dev                        # http://localhost:5173
pnpm tunnel                     # public URL for the Telegram webhook
```

## Layout

- `apps/app`: the Worker (API, webhook, queues, cron, Durable Objects, Workflows) and the React app
- `packages/core`: contracts: Envelope, intents, `can()`, state machines
- `packages/db`: D1 schema (Drizzle); migrations land in `apps/app/migrations`
- `packages/ai`: model harness (intent, extraction, transcription, policy Q&A)
- `packages/channels`: Telegram, WhatsApp Cloud API and Discord adapters
- `docs/PLAN.md`: team plan; `docs/hallpass-blueprint.html`: system design
- `docs/CHANNELS.md`: channel behavior and WhatsApp test-number setup

Starter: Vite + React scaffold written by hand; no template repo used.
