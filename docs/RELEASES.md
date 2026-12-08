# Releases, environments and pull requests

## Environments

| Env | URL | Deploys from | Data | Chat bots |
|---|---|---|---|---|
| Local | http://localhost:5173 | your worktree, `pnpm dev` | local SQLite copy, demo seed | none by default (simulated updates in tests) |
| Staging | https://hallpass-staging.ajstylesmb.workers.dev | `main`, after a PR merges | `hallpass-staging` D1, demo seed | @hallpass_aibot, Hallpass 7-B / 8-A, Hallpass Demo School (Discord) |
| Production | https://hallpass-production.ajstylesmb.workers.dev | a `v*` tag only | `hallpass-production` D1, no seed | none until launch (v0.5.0), then separate production bots |

Hallpass uses the dedicated Ajstylesmb Cloudflare account for hosted resources. Each environment has its own Worker,
D1 database, R2 bucket, queues, Vectorize index and workflow. The environments share account quotas. Secrets are per environment
(`wrangler secret put X --env staging`); the local copies are `.env.staging` / `.env.production` in the main
checkout and are never committed.

Set `VITE_TURNSTILE_SITE_KEY` to the environment's public widget key before building. Set the matching
`TURNSTILE_SECRET` on the Worker. The widget must allow the Worker's hostname for registration and invites.

Deploy by hand (until CI does it):

```bash
cd apps/app
pnpm deploy:staging      # tests, typecheck, remote migrations, build, deploy
pnpm deploy:production   # same, and refuses unless the tree is clean and HEAD is a v* tag
```

Both scripts apply migrations before the deploy. There is no bare `deploy` script on purpose: the top-level
Wrangler config is for local dev only.

Rollback: `pnpm wrangler rollback --env <env>` returns the Worker to its previous version. Migrations do not
roll back, so a release with a schema change must keep the previous code working on the new schema, or ship a
forward fix. D1 Time Travel can restore the database to a point in time (`wrangler d1 time-travel restore`).

Re-seeding staging (only after a schema reset):
`pnpm wrangler d1 execute hallpass-staging --remote --env staging --file=./seed.sql`, then immediately
rotate the demo passwords as described next. Production never gets the seed.

Staging is public, so its demo logins do not use the seed's password. After any re-seed, set every demo
account's password to `STAGING_DEMO_PASSWORD` from `.env.staging` (hash it with `hashPassword` from
`better-auth/crypto` and update `auth_account`). `/ops/*` on staging also needs the staging `OPS_TOKEN`.

Never bulk-upload `.dev.vars` or `.env` to a deployed environment: they hold `ENVIRONMENT=dev`, which turns on
the persona switch. Set deployed secrets key by key, or from `.env.staging` / `.env.production`.

## Versions

Semantic versions, tagged on `main`. Each version has one scope, written down before work starts; a PR that
does not fit the current scope waits for the next version.

| Version | Scope | Status |
|---|---|---|
| v0.1.0 Foundation | Monorepo, contracts, D1 schema, auth and scoped repo, Telegram gateway/outbox/reminders, Discord setup and commands, AI harness with evals, web app shell, brand kit | tagged |
| v0.2.0 Live scenario | Staging and production deploys, the 8-step interview scenario end to end on staging with real data in the UI, persona switch, demo requests, Discord Gateway, CI | in progress |
| v0.3.0 Beyond the brief | Teacher tracker map and cover desk live, morning briefings, parent digests in four languages, homework collision warning, "why did this happen", policy Q&A | planned |
| v0.4.0 WhatsApp | Cloud API adapter, templates, 1:1 flows for parents and students | planned |
| v0.5.0 Launch | Landing page from Claude Design, production bots, custom domain, runbook drills | planned |
| v1.0.0 Submission | README and ADRs, threat model, demo video, implementation note | planned |

Each version gets a GitHub milestone. Every PR is assigned to one. `CHANGELOG.md` lists what each tag added.

## Branches

- `main` is the only long-lived branch. It is always deployable and always matches staging.
- One feature = one branch = one PR. Cut it from the latest `main`:
  `git fetch origin && git switch -c <seat>/<short-scope> origin/main`.
  Prefixes: `ui/`, `be/`, `ds/`, `ai/`, `cto/`.
- At most one open feature PR per seat; an urgent fix may run alongside it. Branches are deleted when their PR
  merges (squash merge only).
- One exception: `assets/pr-screens`, an image-only branch that holds screenshots for PR bodies. It is never
  merged and has no code.
- No branches off branches, no long-running feature branches. If work is too big for one PR, split the scope.

## Pull requests

Before opening:
1. `pnpm test && pnpm typecheck` pass.
2. A code review subagent has read the diff (`/code-review`, or a fresh subagent given only the diff and this
   doc), and its findings are fixed or listed under Risks.
3. A red-team pass for anything touching auth, scoping, webhooks, uploads, the model boundary or data writes.
   The Distributed Systems seat red-teams other seats' PRs and comments on them; its own PRs get a separate
   red-team subagent.

The PR itself:
- Title: conventional commit in plain words, `feat(scope): what the user gets`.
- Label: `CodeMongerrr – <Seat>`. Milestone: the version it belongs to.
- Body, in this order: `## Summary` (two plain sentences, then `type · area · status · risk`), `## What & why`,
  `## Key decisions`, `## Testing`, `## Risks / follow-ups`. Under 600 words. Run the `humanizer:humanizer`
  skill on the body before posting.

Merging: the CTO reviews; CodeMongerrr approves and merges (squash). After merge, staging is redeployed.

## Releasing

1. All PRs for the version are merged and staging has run the scenario cleanly.
2. Update `CHANGELOG.md` in a `cto/release-vX.Y.Z` PR.
3. After it merges: tag `vX.Y.Z` on `main`, check out the tag, run `pnpm deploy:production` (migrations first,
   then the deploy), and check `/api/health`.
