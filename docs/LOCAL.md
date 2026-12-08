# Testing locally

```bash
pnpm install
cp .env.example .env          # fill in, or copy the team's .env
cp .env apps/app/.dev.vars    # the Worker reads secrets from here
pnpm db:migrate
pnpm db:seed
pnpm dev                      # http://localhost:5173
```

## Logins

The seed creates one school, "Hallpass Demo School", with classes 7-B and 8-A. Locally every web login uses the demo
password written in the header of `apps/app/seed.sql`. Staging has the same accounts with a different, random
password (`STAGING_DEMO_PASSWORD` in `.env.staging`); production has no seed.

| Email | Role | Sees |
|---|---|---|
| admin@hallpass.test | Admin | whole school, audit, failed deliveries, tracker |
| coord@hallpass.test | Coordinator | whole school (an admin until the coordinator role lands) |
| rao@hallpass.test | Teacher, 7-B | 7-B board, approvals, tracker |
| das@hallpass.test | Teacher, 8-A | 8-A board, approvals, tracker |
| riya@hallpass.test | Student, 7-B | her own work |
| aarav@hallpass.test | Student, 7-B | his own work |
| meera@hallpass.test | Student, 8-A | her own work |
| sunita@hallpass.test | Parent of Riya | Riya only, plain-language status |

Wrong-context checks to try: sign in as Riya and open Aarav's work; sign in as the 7-B teacher and open the 8-A
board. Both must be refused and show up in the audit log.

## Chat

- Class join codes: 7-B `HP7B42`, 8-A `HP8A42` (send `/link <code>` in a class group).
- `/as <persona>` switches a linked chat account to a seeded person, only when `ENVIRONMENT=dev`. `/as me`
  switches back.
- The real bots (@hallpass_aibot and the Hallpass Discord app) belong to staging. Do not point them at a
  laptop: staging would go deaf until someone points them back.
- To test chat locally, create your own dev bot with @BotFather, put its token and a webhook secret in your
  `apps/app/.dev.vars`, run `pnpm tunnel`, then `pnpm tsx scripts/telegram-setup.ts <tunnel-url>`.
  Most chat logic is covered offline by the simulated updates in the test suite.
