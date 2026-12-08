# Hallpass runbook

Run commands from `apps/app`. Production commands need `wrangler login` on the Cloudflare account in `wrangler.jsonc`,
and the real `database_id` there (it says `local-only` until the first deploy; every `--remote` and time-travel command fails until then).

## Restore D1 to a point in time (Time Travel)

D1 keeps 30 days of history on the paid plan (7 on free). A restore rewinds the whole database; nothing after that moment survives.

1. Stop writes: pause the agent from the admin page, and remove the Telegram webhook so updates wait at Telegram (they are kept for 24 h):
   `pnpm tsx ../../scripts/telegram-setup.ts --info` to record the URL, then call `deleteWebhook` (without `drop_pending_updates`).
2. Find the moment just before the damage. Audit events and `inbound_messages.received_at` give exact times.
3. Get a bookmark for it and note the current one, so the restore can itself be undone:
   ```bash
   npx wrangler d1 time-travel info hallpass --timestamp=2026-12-08T10:15:00+05:30
   npx wrangler d1 time-travel info hallpass
   ```
4. Restore:
   ```bash
   npx wrangler d1 time-travel restore hallpass --bookmark=<bookmark from step 3>
   ```
5. Check: `npx wrangler d1 execute hallpass --remote --command "SELECT max(created_at) FROM audit_events"`.
6. Resume: set the webhook again (`pnpm tsx ../../scripts/telegram-setup.ts https://<host>`). Telegram replays what it held.
   Only updates that arrived after step 1 are replayed. Messages we acknowledged between the restore point and step 1
   are gone from D1; rebuild what matters from `audit_events` exports and the R2 originals, and tell the affected teachers.
7. R2 files are not rewound. Objects are keyed by sha256, so files written after the restore point are orphans, not damage.

## Messages stuck or failing

- **Start at Operations → Service health** (`GET /ops/health`, admin session, one school). It reads:
  - **What's affected**: school workflows with sends waiting over 10 minutes or failed today.
  - **Scheduled jobs**: the Ticker's last quarter-hour run and next alarm. Delayed if over 20 minutes old or stopped. Not known if the Ticker can't be reached.
  - **Outgoing messages**: waiting, oldest waiting, held for quiet hours, and 24 h counts (accepted by the platform, failed, dropped as no longer needed).
  - **Provider unavailable**: 3 or more retryable provider errors (5xx, 429, network) in the last hour.
  - **AI use today**: spend by task against its daily limit, with what still works past it. "Budget limit reached" clears at the school's midnight; nothing to do.
- **Dead letters**: admin dashboard, or `GET /ops/dead` (admin session). Each item says its workflow, who would get it (a role, never an id) and whether a retry can work. A Discord answer older than 15 minutes, and a send the platform already accepted, are refused. `POST /ops/dead/<inbound|outbox>/<id>/retry` requeues one, once; it is audited as `dlq.retry`. A retried reminder is rechecked against current work and consent before it goes out.
- **Nothing is moving**: the reconciler cron (every minute) re-enqueues `received`/expired `processing` inbound rows and `pending` outbox rows older than a minute. If it is not running, check `triggers.crons` and the Worker's cron logs.
- **Telegram errors**: `pnpm tsx ../../scripts/telegram-setup.ts --info` shows `last_error_message` and the pending count.
- **Bot blocked by a user**: outbox rows end `failed` with `403 Forbidden: bot was blocked by the user`. Not retryable; the person has to start the bot again.

## Run jobs by hand

```bash
curl -X POST "https://<host>/ops/run?job=sweep" -H "Authorization: Bearer $OPS_TOKEN"     # reminders
curl -X POST "https://<host>/ops/run?job=briefing&force=1" -H "Authorization: Bearer $OPS_TOKEN"  # briefing now (without force=1 it only sends 07:30-07:59)
```
Both are idempotent: running them twice sends nothing new.

## Rotate secrets

- Webhook secret: `wrangler secret put TELEGRAM_WEBHOOK_SECRET`, then rerun `telegram-setup.ts` so Telegram sends the new one. Between the two steps the webhook answers 401 and Telegram retries.
- Bot token: revoke in BotFather, `wrangler secret put TELEGRAM_BOT_TOKEN`, rerun `telegram-setup.ts`.

## The clock (Ticker)

Deployed environments have no cron triggers (the account's free-plan slots are taken). The `Ticker` Durable Object
(`apps/app/worker/jobs/ticker.ts`) holds an alarm for the next minute. Each alarm re-arms first, then runs the
reconciler, and on quarter hours the reminder sweep, briefings, stale check-ins, Discord role sync and idempotency
purge. A missed quarter hour runs on the next tick. Any request to the Worker re-arms a lost alarm, and so does the
deploy scripts' health check.

```bash
curl -X POST "https://<host>/ops/ticker?action=status" -H "Authorization: Bearer $OPS_TOKEN"  # nextAlarm, lastQuarter, stopped
curl -X POST "https://<host>/ops/ticker?action=stop"   -H "Authorization: Bearer $OPS_TOKEN"  # stops it; holds until start
curl -X POST "https://<host>/ops/ticker?action=start"  -H "Authorization: Bearer $OPS_TOKEN"  # arms the next minute
```
Logs: `wrangler tail --env <env>` and look for `"at":"tick"` (a job failed) or `"at":"ticker"`.
