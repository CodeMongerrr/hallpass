<p align="center"><img src="brand/logo/mark.svg" width="72" alt="Hallpass"></p>

<h1 align="center">Hallpass</h1>

<p align="center">School operations in the chat apps teachers, students and families already use, with a web app for staff.<br>The model proposes, fixed rules check every action, and a person approves anything that matters.</p>

<p align="center">
  <a href="https://hallpass-production.joshionchain.workers.dev"><b>Live app</b></a> ·
  <a href="https://t.me/hallpass_aibot"><b>Telegram bot</b></a> ·
  <a href="https://github.com/CodeMongerrr/hallpass/releases/tag/v1.0.1"><b>Demo video and docs</b></a> ·
  <a href="docs/implementation-note.md"><b>Implementation note</b></a>
</p>

Built for the SIM Senior Engineering take-home, "School Operations Agent Platform" (v2.0).

## Try it

| | Link | What it is |
|---|---|---|
| Live app | https://hallpass-production.joshionchain.workers.dev | Production. Starts empty: register your own school and run the scenario from step one. |
| Sample school | https://hallpass-staging.joshionchain.workers.dev | Staging, pre-filled with Lodha World School (classes 7-B and 8-A, assignments, submissions, attendance). Web only. |
| Telegram | [@hallpass_aibot](https://t.me/hallpass_aibot) | Connected to the live app. Link an account with `/start <invite code>`. |
| WhatsApp | +1 555 628 9742 | Meta Cloud API test number. Test mode only reaches pre-registered phones, so it is shown in the demo video rather than open to everyone. |
| Demo video | [Release v1.0.1](https://github.com/CodeMongerrr/hallpass/releases/tag/v1.0.1) | 10 minutes: registration, roster import, brief parsing, chat, reminders, feedback, access denial, audit trail. |

### Demo accounts (sample school)

All accounts below use the password `TgPDjS0A-zimcZsDHsgbYkzB` on the sample school only. Data there is test data and is reset from time to time.

| Role | Email | Good for |
|---|---|---|
| Admin | `admin@hallpass.test` | Overview, people and invites, roster import, operations, reminders, activity log |
| Coordinator | `coord@hallpass.test` | Morning briefing, teachers, cover |
| Teacher, 7-B Maths | `rao@hallpass.test` | Brief upload and review, class boards, feedback, attendance, inbox |
| Teacher, 8-A | `das@hallpass.test` | Wrong-class checks against 7-B |
| Student, 7-B | `riya@hallpass.test` | Student home, hand-in, doubts with voice |
| Student, 7-B | `aarav@hallpass.test` | Same, linked to Telegram in the video |
| Parent | `sunita@hallpass.test` | Two children, Hindi translation, weekly digest and messages |

### Five-minute tour

1. **Brief:** sign in as Ms. Rao › Academic work › New assignment › Start from a brief. Click *Try a sample brief* (it has no due date), then *Read the brief*. Hallpass quotes where each field came from and asks for the missing date before anything can be published.
2. **Roster:** sign in as admin › People › Roster import. Paste or upload a roster; near-duplicates are flagged and nothing is created until you approve.
3. **Reminders:** admin › Operations › Reminders › *Preview* (sends nothing), then *Run now*. Quiet hours, stuck and submitted students each get a different decision.
4. **Access:** as Riya, open `/admin`; as Ms. Rao, open `/teacher/classes/cls_8a`. Both are refused on the server.
5. **Audit:** admin › Operations › Activity › Outcome *Needs attention*. Open any entry to follow its trace.

Sample files for the parser (rosters, a brief, a reminder policy, an attendance register) are attached to the release as `Hallpass_Test_Pack.zip`.

## Architecture

```mermaid
flowchart TD
  Web["Web App (React 19 + Vite + Tailwind)"] -->|"Same-origin /api/* + /live WS"| Worker
  TG["Telegram Webhook"] -->|"/webhooks/telegram"| Worker
  WA["WhatsApp Cloud API"] -->|"/webhooks/whatsapp"| Worker
  DC["Discord Interactions / Gateway"] -->|"/webhooks/discord"| Worker

  subgraph Worker["Cloudflare Worker (apps/app)"]
    API["Hono API + Better Auth + Idempotency"]
    Repo["Scoped Repo: repo(db, actor) + can()"]
    InQ["Inbound Queue Consumer"]
    OutQ["Outbox Queue Consumer"]
    WF["ParseDocument Workflow"]
    Ticker["Ticker DO (1m Reconciler + 15m Jobs)"]
    Live["SchoolLive DO (WebSockets)"]
  end

  API --> Repo --> D1[("D1 SQLite")]
  InQ --> Repo
  InQ --> AI["@hallpass/ai (OpenRouter / Workers AI)"]
  WF --> AI
  WF --> D1
  OutQ --> TG
  OutQ --> WA
  OutQ --> DC
  Ticker --> OutQ
  Repo --> R2[("R2 Files (school/sha256)")]
  Repo --> Live
```

## Run Locally

```bash
pnpm install
cp .env.example .env            # fill in TELEGRAM_BOT_TOKEN, OPENROUTER_API_KEY, BETTER_AUTH_SECRET
cp .env apps/app/.dev.vars      # Wrangler reads Worker secrets from .dev.vars
pnpm db:migrate
pnpm db:seed                    # optional demo school ("Lodha World School", 7-B & 8-A)
pnpm dev                        # http://localhost:5173
pnpm tunnel                     # optional public URL for Telegram/WhatsApp webhooks
```

Seeded demo logins (password `hallpass-demo` locally; see `apps/app/seed.sql` and `docs/LOCAL.md`):
`admin@hallpass.test`, `coord@hallpass.test`, `rao@hallpass.test` (7-B), `das@hallpass.test` (8-A), `riya@hallpass.test`, `aarav@hallpass.test`, `sunita@hallpass.test` (guardian).

### Tests, Typecheck & Evals

```bash
pnpm typecheck                  # TypeScript across all workspace packages
pnpm check                      # Core suite (in-memory SQLite, scripted models, DOM routes/UX)
pnpm test                       # Core + deep suite (Miniflare D1, migrations, auth/scoping HTTP matrices)
HALLPASS_LIVE_EVAL=1 HALLPASS_LIVE_BUDGET_USD=0.25 pnpm eval --real   # Live model eval (capped)
```

## Assumptions

- **Single-school tenancy per account:** Every user, class, document, and audit event belongs to one `school_id`; cross-school interaction in chat or HTTP is refused and audited.
- **Invite-only onboarding:** Schools self-register (`POST /api/register`); teachers, students, and guardians join via scoped, single-use, 72-hour SHA-256 hashed invites (`POST /api/redeem` or `/start <code>` / `JOIN <code>`).
- **Age & channel split:** Telegram/WhatsApp/Discord handle class groups (13+) and 1:1 updates; WhatsApp runs 1:1 (Meta Groups API is limited to 8 participants on Official Business Accounts) and respects the 24-hour customer-service window with an approved template fallback (`WHATSAPP_TEMPLATE`).
- **Free-plan scheduler:** Because Cloudflare Free cron slots were exhausted, the `Ticker` Durable Object drives 1-minute reconciliation and 15-minute reminder/briefing sweeps via self-rearming alarms (`apps/app/worker/jobs/ticker.ts`).

## Domain & Access Model

- **Core Entities (`packages/db/src/schema/core.ts`):** `schools`, `grades`, `classes`, `users`, `coordinator_scopes`, `teacher_classes`, `students` (with deterministic `roster_key`), `student_guardians` (`opted_in_at`, `messages_paused_at`), `student_groups`, `assignments`, `assignment_targets` (`class` | `group` | `student`), `work_items`, `submissions` (versioned `attempt`), `feedback`, `documents` (`owner_kind`: `school` | `class` | `teacher` | `assignment` | `student`), versioned `policies`, `invites`, `channel_identities`, `class_chats`, and `audit_events`.
- **Explicit State Machines (`packages/core/src/state.ts`):**
  - `ASSIGNMENT`: `draft -> pending_approval -> published -> closed` (or `cancelled` from open states).
  - `WORK`: `assigned -> in_progress -> blocked -> submitted -> revision_requested -> completed`. Overdue status is derived (`isOverdue`), never stored.
- **Authorization (`packages/core/src/policy.ts`):** Pure `can(actor, action, resource)` checks `schoolId` -> `role` -> scope (`school`, `class`, `staff`, `self`, `child`). All D1 queries route through `repo(db, actor)` (`apps/app/worker/api/repo.ts`).
- **Wrong-Context Safety:** Student files posted in class groups are deleted by the bot and acknowledged via DM (`movedToDm`); personal intents in groups are redirected privately.

## Parser & Intent Strategy

- **Zero-tool LLM boundary (`packages/ai`):** Models receive no tools and no internal IDs. Untrusted text is wrapped in nonced `dataBlock` tags and scanned by `detectInjection()` (`packages/ai/src/injection.ts`).
- **Document parsing:**
  - *Briefs & Policies:* Workers AI `toMarkdown` (PDF/DOCX) and vision transcription (`packages/ai/src/brief.ts`) extract structured fields (`BriefFields`, `PolicyFields`). Plain code checks `sourceQuote` against document text, validates dates/classes, and surfaces `ambiguities[]` as follow-up questions before human approval (`ParseDocument` Workflow / `/api/briefs/:id/approve`).
  - *Rosters:* Deterministic CSV/table parser (`packages/ai/src/roster.ts`) + image extraction (`roster-image.ts`) classifies rows as `exact`, `near`, or `new`; near matches always require explicit human resolution (`mergeInto` / `new` / `skip`).
  - *Voice & Submissions:* Whisper (`@cf/openai/whisper-large-v3-turbo`) transcribes audio (`/api/doubts/transcribe`, submission transcripts); uploads verify MIME, magic bytes, UTF-8/NUL bytes, and 20 MB limits before R2 storage (`school/sha256`).
- **Intent layer (`packages/core/src/intents.ts`, `packages/ai/src/classify.ts`):** Closed 23-intent enum including `unknown`, `unsafe`, and `out_of_scope`. Low confidence (`< 0.7`), close top-2 margin (`< 0.1`), role mismatches, or rule-fallback classifications prompt one-tap clarification instead of auto-acting.

## Known Limitations & Trade-Offs

- **Telegram idempotency gap:** Telegram Bot API lacks an idempotency key; a Worker crash between Telegram accepting a send and D1 recording `provider_message_id` can resend once (see `docs/threat-model.md` F7).
- **DOCX container inspection:** Magic-byte sniffing verifies zip/OOXML signatures, relying on Workers AI `toMarkdown` without deep zip-entry scanning (`docs/threat-model.md` F5).
- **Chat voice & intent handlers:** Web `/api/doubts/transcribe` is wired to Whisper, whereas inbound chat voice-note auto-transcription is not yet wired in `inbound.ts`; several classified admin/guardian intents (`policy_upload`, `roster_import`, `parent_opt_in`, `escalation_ack`) execute via web/API flows rather than chat commands.
- **Strict JSON schema enforcement:** `provider.require_parameters` is left off for Haiku 5.5 compatibility, relying on Zod validation + one repair turn + fallback model (`packages/ai/src/client.ts`).
- **Test scope:** Web route/UX tests (`routes.test.tsx`, `ux.test.tsx`) run against mocked fetch/demo data; live model behavior is gated separately in `evals/run.mts`.

## Documentation & ADRs

- **ADRs:** [0001 Worker & D1 Tenancy](docs/adr/0001-cloudflare-worker-and-d1-tenancy.md) · [0002 Model Proposes, Code Decides](docs/adr/0002-model-proposes-code-decides.md) · [0003 Canonical Envelope & Channel Safety](docs/adr/0003-canonical-envelope-and-channel-safety.md)
- **Security & Ops:** [Threat Model](docs/threat-model.md) · [Runbook](docs/runbook.md) · [Channels](docs/CHANNELS.md) · [Testing](docs/TESTING.md) · [AI Harness](docs/ai-harness.md) · [AI Review](docs/ai-review.md)

## Layout

- `apps/app`: Cloudflare Worker (API, webhooks, queues, Ticker/Live DOs, `ParseDocument` Workflow) and React 19 web app
- `packages/core`: Contracts (`Envelope`, `INTENTS`, `can()`, `ASSIGNMENT`/`WORK` state machines, typed errors)
- `packages/db`: Drizzle D1 schema (`apps/app/migrations`)
- `packages/ai`: Model harness, extraction, roster matching, injection checks, library/policy Q&A, evals
- `packages/channels`: Telegram, WhatsApp Cloud API, and Discord adapters

Starter: Vite + React scaffold written by hand; no template repo used.
