# Changelog

## v0.2.0 (in progress)

- Staging and production environments on Cloudflare, each with its own Worker, D1, R2, queues and index.
- One per-minute cron per Worker; 15-minute jobs run on minutes divisible by 15.

## v0.1.0 Foundation

- Monorepo: one Cloudflare Worker serving API, webhooks, queues, cron, Durable Objects, Workflows and the web app.
- Shared contracts: message envelope, intents, `can()` access policy, state machines, typed errors.
- D1 schema for the school domain, teacher tracker, queues and model runs.
- Auth (email and password sessions), scoped repository, school, assignment, work and tracker endpoints, demo seed.
- Telegram: webhook gateway, inbound queue, outbox, reminders, live socket, reconciler, class linking.
- Discord: interactions, slash commands, `/hallpass setup` and role sync.
- AI harness: intent classification, document extraction, roster parser, voice, policy Q&A; eval at 67/67.
- Web app shell for all roles, brand kit (logo, tokens, icons, share images), failed-deliveries panel.
- Red-team security suite, threat model and runbook.
