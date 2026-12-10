# ADR 0001: Single Cloudflare Worker, D1 Scoped Repository, and Durable Object Clock

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

Hallpass needs an HTTP API, static React SPA, chat webhooks (Telegram, WhatsApp, Discord), background queues, scheduled reminders, real-time dashboard updates, and multi-step document approval workflows—ownable by a small team on a 4–6 day build without managing separate services, CORS, or external brokers.

Because Cloudflare D1 (SQLite) has no row-level security (RLS) and our Cloudflare account's free-plan cron trigger slots were already exhausted, multi-tenant isolation and reliable 15-minute scheduling also needed explicit structural guarantees.

## Decision

1. **One Cloudflare Worker (`apps/app`)** serves the React SPA assets, Hono API (`/api/*`), channel webhooks (`/webhooks/*`), WebSocket `/live`, `/ops/*`, Queue consumers (`hallpass-inbound`, `hallpass-outbox`, `hallpass-dlq`), Durable Objects (`SchoolLive`, `DiscordGateway`, `Ticker`), and the `ParseDocument` Workflow.
2. **All school-scoped D1 access goes through `repo(db, actor)`** (`apps/app/worker/api/repo.ts`), which injects `school_id` on every query and calls `can(actor, action, resource)` (`packages/core/src/policy.ts`) before reads and writes.
3. **Atomic state + audit + outbox writes** use `db.batch()` so domain transitions, `audit_events` rows, and `outbox` messages succeed or fail together.
4. **Scheduling via the `Ticker` Durable Object** (`apps/app/worker/jobs/ticker.ts`): holds a 1-minute alarm that re-arms itself first, runs the inbound/outbox reconciler every minute, and runs reminder sweeps, morning briefings, stale check-ins, Discord role sync, and idempotency purges on quarter-hours. Any request to the Worker ensures the alarm is armed.

## Consequences

- **Pros:** Zero CORS between SPA and API; local dev (`vite dev` + Miniflare) mirrors production bindings; single atomic `db.batch()` replaces distributed transactions across API, audit, and messaging; missed alarms self-heal via `job_runs` checkpoints.
- **Cons / Migration path:** No DB-enforced RLS means a raw `env.DB` query bypassing `repo()` could leak tenant data—mitigated by red-team route/scoping tests (`acceptance.test.ts`, `repo.test.ts`). When moving to Workers Paid, `triggers.crons` (`["* * * * *"]`) can replace or backstop the `Ticker` alarm.
