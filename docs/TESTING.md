# Testing

Two commands. Both work in a clean clone after `pnpm install`, with no `.env`, no `.dev.vars` and no network.

| Command | Runs | Time | Use it |
|---|---|---|---|
| `pnpm check` | the **core** suite: in-memory SQLite, scripted model, DOM pages on demo data | about a minute | before every push; CI runs it with `pnpm typecheck` (`.github/workflows/check.yml`) |
| `pnpm check:deep` | core plus the **deep** suite: real local D1 (Miniflare), real sign-ins, HTTP route matrices | several minutes | before review of any change to `apps/app/worker/`, migrations or auth |

`pnpm test` is the same as `pnpm check:deep`; the deploy scripts run it.

Live model calls are not in either. They are a separate stage that needs an explicit flag and has a spending cap:

```
HALLPASS_LIVE_EVAL=1 HALLPASS_LIVE_BUDGET_USD=0.25 pnpm eval --real
```

Without the flag it exits 2. Once the budget is spent it makes no more calls and the run fails as over budget.
CI runs this stage as the `live-eval` job in `.github/workflows/check.yml`, only on pull requests from this repository
that change `packages/ai/` or `evals/`. It fails the job when the eval fails, puts the run's cost in the job summary,
and keeps the results JSON as the `live-eval-results` artifact. Fork pull requests never run it.
Every results file in `evals/results/` has a `stage` field: `offline-pipeline-only` proves the pipeline, not model quality.
Do not cite offline results, or anything from `pnpm check`, as staging or live proof (#90).

## What each suite covers

**Core** (`vitest --project core`): `packages/**`, `evals/eval.test.ts`, `apps/app/src/**` (web), `tests/**`.

- Auth and scope on chat, webhooks, ops routes and uploads: `tests/security/*.test.ts`.
- State machines, races, out-of-order and duplicate callbacks on approvals: `tests/acceptance/races.test.ts`, `tests/security/{outbox,webhook,reminders}.test.ts`.
- Document and intent fixtures, model failures and fallbacks: `tests/acceptance/model-fixtures.test.ts`, `evals/eval.test.ts`, `tests/security/ai-failure.test.ts`.
- Migrations on a fresh database and on an older seeded copy: `tests/acceptance/migrations.test.ts`.
- Role pages: `apps/app/src/routes.test.tsx` renders the real route table and Shell in happy-dom with the demo data.

**Deep** (`vitest --project deep`): `apps/app/worker/**/*.test.ts`, each on a real local D1 with migrations and `seed.sql`.

- Every API route without a session, staff-only routes as a student and a parent, cross-school and cross-class ids,
  one write sent twice at once: `apps/app/worker/api/acceptance.test.ts`.
- Repo scoping, HTTP sign-in and idempotency, tracker, attendance, doubts, lessons, insights, demo reset: the other files there.

Not covered by either: pixel layout at phone width (the tests check that the phone tab bar exists with the same places
and names, not how it looks), and a real browser. Check those by hand in the browser preview before a UI review.

## Reading a failure

Test names start with a rule id and say the rule (`ROUTE-1 student opening /admin/settings lands on their own home`).
Assertions carry the step in plain words, so the first line of a failure is the cause:

- `Step never happened: redirect to /student. At /admin/settings, page says: ...` (a page wait, with where it stopped)
- `staff-only routes a student could use: ["GET /audit -> 200 ..."]` (the route, status and start of the body)
- `questions raised for doc-wrong-model-claims: expected [...]` (the fixture id and the diff of rules)
- `rows in users after migrating the older seed: expected 9, received 0` (the table)

Run one file or one rule: `pnpm vitest run tests/acceptance/races.test.ts -t RACE-1`.

## Inspecting a failure without student data

- Every fixture is synthetic: fictional names, `*.test` emails, made-up numbers. Tests never read a real database,
  R2 bucket, `.env` or `.dev.vars`; the deep suite's D1 lives in memory and is gone after the run.
- To see state at a failure, add a temporary `console.log(h.sql("SELECT ..."))` (core) or
  `await env.d1.prepare("SELECT ...").all()` (deep). Do not copy rows from staging or production into a fixture.
- If a bug only shows with real data, write a new synthetic fixture that has the same shape (same counts, states, dates)
  and no names, phones or message text from the real school.
- `evals/results/*.json` stores model output text from fixtures only. Never run `pnpm eval --real` against prompts
  built from a real school's messages.

## Adding a fixture

| Fixture | Where | Shape |
|---|---|---|
| Uploaded document (brief, prompt-like text, bad scan text, wrong model claim) | `tests/fixtures/model.json` `documents` | `text` (the file text), `model` (fields as `[value, confidence, quote]`, leave out what the model did not find), `expect` (`field:reason` list, empty if clean) |
| Unreadable scan | `tests/fixtures/model.json` `scans` | `toMarkdown` result the converter returns |
| Chat message (unknown intent, prompt-like) | `tests/fixtures/model.json` `messages` | `role`, `text`, optional `modelSays` (a fooled model), `expect.intent` and `expect.decision` |
| Model failure | `tests/fixtures/model.json` `modelFailures` | `throws` (`upstream`, `not_configured`) or `returns` (bad output) |
| Golden model sets | `evals/intents.jsonl`, `evals/briefs.json`, `evals/messages.json` | see `evals/lib.mts`; tag each case |
| Two schools, one class each, chat links | `seed()` in `tests/security/harness.ts` | SQL rows; ids `schA`/`schB`, Telegram 501-503 / 601-603 |
| Two schools, two classes in School A, every role | `fixture()` in `apps/app/worker/api/test-db.ts` | Drizzle rows; `actors` gives one per role |
| Older seeded copy | `tests/fixtures/older-seed-NNNN.sql` | `seed.sql` from git at that migration (`git show <commit>:apps/app/seed.sql`), never edited after |
| Web pages | `apps/app/src/mocks/data.ts` | the demo school; tests open it with `?demo` |

Every new fixture needs a `rule` (or a test name) that says what must happen, and at least one case that must pass
cleanly, so a check that flags everything fails too. Run `pnpm check` and read the new test's name in the output.

When a migration changes a table, `MIG-4` covers it automatically. When a migration rewrites data, freeze the current
`seed.sql` as a new `older-seed-NNNN.sql` before the change and add a test like `MIG-3`.

## Requirement to test (#93)

| Requirement | Test |
|---|---|
| Short core suite and explicit deeper suite | `pnpm check`, `pnpm check:deep` (`vitest.config.ts` projects) |
| Live provider calls separate, approved, budgeted | `evals/run.mts` (`HALLPASS_LIVE_EVAL`, `HALLPASS_LIVE_BUDGET_USD`, `stage`) |
| Clean clone, no secrets | `.github/workflows/check.yml`; nothing in core or deep reads `.env` |
| Migrations on a fresh DB | `migrations.test.ts` MIG-1, MIG-2 |
| Migrations on an older seeded copy | `migrations.test.ts` MIG-3, MIG-4 |
| Idempotent retries | `tests/security/outbox.test.ts`, `webhook.test.ts`, `ai-failure.test.ts` (Retry), `apps/app/worker/api/http.test.ts` (Idempotency-Key), `acceptance.test.ts` RACE-2 |
| Race conditions | `races.test.ts` RACE-1, `acceptance.test.ts` RACE-2, `outbox.test.ts` (concurrent lease), `attendance.test.ts`, `tracker.test.ts` |
| Out-of-order updates | `races.test.ts` ORDER-1, ORDER-2, ORDER-3, `reminders.test.ts` (older run finishing late), `tracker.test.ts` (stale check-in) |
| Duplicate callbacks | `races.test.ts` DUP-1, DUP-2, `webhook.test.ts` (replayed button press, double delivery), `whatsapp.test.ts`, `discord.test.ts` |
| Unauthorized direct routes (API) | `acceptance.test.ts` AUTH-1, AUTH-2, SCOPE-1; `tests/security/routes.test.ts` |
| Unauthorized direct routes (web) | `routes.test.tsx` ROUTE-1, ROUTE-2, ROUTE-3 |
| Two schools, two classes | `acceptance.test.ts` SCOPE-1, `repo.test.ts`, `tests/security/*` |
| Role navigation | `routes.test.tsx` NAV-1, NAV-2 |
| Save, empty and error states | `routes.test.tsx` STATE-1 to STATE-4 |
| Journey back from a detail link | `routes.test.tsx` JOURNEY-1, STATE-3 |
| Accessible controls | `routes.test.tsx` A11Y-1 |
| Representative narrow layout | `routes.test.tsx` NAV-2 (phone tab bar has the same places); pixel layout by hand |
| Ambiguous briefs | `model.json` doc-ambiguous-brief; `evals/briefs.json` |
| Bad scans | `model.json` scan-blank-page, scan-converter-error, doc-bad-scan-text |
| Prompt-like uploaded text | `model.json` doc-prompt-like-upload, plus the ParseDocument end-to-end test |
| Unknown intent | `model.json` msg-unknown-hmm, msg-unknown-emoji; `evals/intents.jsonl` |
| Observable fallback | `model.json` fail-upstream, fail-bad-json, fail-no-key (ai_runs row, `model: "rules"`, asks first) |
| Incorrect model claims | `model.json` doc-wrong-model-claims, msg-prompt-like; `evals/messages.json` (invented drafts) |
| Model failures | `model.json` modelFailures; `tests/security/ai-failure.test.ts` |

## Known gaps (not proof yet)

- Web role and state tests (`apps/app/src/routes.test.tsx`) render against demo mocks, not live API responses. The API side is covered by `acceptance.test.ts`; joining a page to a real response is the staging run in #90.
- Layout at phone width is checked structurally (both navs exist, same places), not visually. Pixel checks at 360 and 1280 px are manual, and #90 is where they happen.
- The upload-to-extract path is tested with the extractor wired inside the test; the real staging extraction is part of #90.
- The live model stage's budget cap is checked before each call. Calls already in flight can overshoot it by up to one concurrent batch.
