# Hallpass MVP plan

The team works from this file. If you change a contract here, say so in your commit message.
Blueprint (system design, rubric, state machines): `docs/hallpass-blueprint.html`.
Assignment brief: SIM Senior Engineering take-home, "School Operations Agent Platform" v2.0.

## 1. What we are building

A school operations agent that runs inside **Telegram class groups** and private chats, with a web app for
registration, admin, review and dashboards. The model proposes; plain code authorizes; a human approves
anything high-impact. Every action is traceable by correlation id.

We go past the brief. The brief is the floor; the features in section 4 are what make it ours.

## 2. Stack (Cloudflare-native)

| Need | Pick | Why |
|---|---|---|
| Compute | One Cloudflare Worker (`apps/app`) | API, webhook, queue consumers, cron, DOs and Workflows in one deployable; `vite dev` runs it all locally in workerd |
| UI | React 19 + Vite + React Router 7 + Tailwind 4, served as Worker static assets | No SSR needed for dashboards; same origin as API, so no CORS |
| API | Hono | Small, typed, built for Workers |
| Database | D1 (SQLite) + Drizzle | Native; migrations in git. No RLS, so tenancy goes through one scoped repo (see 6) |
| Files | R2 | PDFs, images, video, voice notes, keyed by sha256 |
| Jobs | Queues (`hallpass-inbound`, `hallpass-outbox`, DLQ) | Retries with backoff and dead-letter built in |
| Long flows | Workflows (`ParseDocument`) | parse -> validate -> `waitForEvent(approval)` -> commit, survives restarts |
| Scheduler | Cron Trigger every 15 min | Reminder sweep, morning briefings, stale check-ins |
| Live UI | Durable Object `SchoolLive` (hibernating WebSockets) | One per school; dashboards and the tracker map update live |
| Documents | Workers AI `toMarkdown` | PDF, DOCX, images to text without a parser zoo |
| Voice | Workers AI Whisper | Voice-note submissions and "I'm stuck" voice messages |
| Search | Vectorize + Workers AI embeddings | "Can I submit late?" answered from the school's own policy |
| LLM | OpenRouter via Cloudflare AI Gateway | Caching, logs, cost, rate limits, fallback across models |
| Auth | Better Auth on D1 (email + password, sessions) | Real sessions, expiry, logout; no SSO per brief |
| Abuse | Turnstile on sign-up; Workers Rate Limiting binding | Native |
| Tracing | Workers Observability + correlation id on every log | In-app trace view built from audit events |
| Chat | Telegram Bot API, webhook with secret token | Groups per class, forum topics per assignment |

Deploy is not needed for development. Telegram reaches local dev through `pnpm tunnel` (cloudflared).
Queues need the Workers Paid plan when deployed; locally they run free.

## 3. Telegram design

- **One bot, many groups.** Each class has a Telegram group (supergroup with Topics on). A teacher adds the bot,
  makes it admin, and sends `/link <class join code>`. That binds `chat_id -> class_id` in `class_chats`.
- **Privacy mode.** We keep BotFather privacy mode **disabled** so the bot can read "stuck on Q3" in a group.
  The bot only acts on messages from linked users; everything else is ignored, not stored.
- **Group vs DM.** Group: announcements, assignment topics, public "who's done" counts (no names unless the
  teacher enables it). DM: anything personal: submissions, feedback, blocked help, grades, guardian digests.
  If a student posts a submission in the group, the bot deletes it (admin right), DMs them a receipt, and
  logs it. Wrong-context safety by design.
- **Topics.** Each published assignment gets a forum topic in its class group (`createForumTopic`). Questions
  about it stay in that thread, so intent routing already knows which assignment they mean.
- **Linking.** A student cannot be DMed until they start the bot. Invites are deep links
  `t.me/<bot>?start=<code>` posted by the teacher or sent to parents; `/start <code>` links the Telegram
  user to the student or guardian record. Codes are single-use, 72 h, stored hashed.
- **Join detection.** `chat_member` updates tell us who joined a class group; unknown joiners get a one-tap
  "Which student are you?" DM that only lists that class's unlinked names.
- **Buttons.** Approvals, clarifications and parent acknowledgements are inline keyboards. A button press carries
  `proposalId` and is idempotent.
- **Commands per scope** via `setMyCommands`: students see `/mywork /stuck /submit`; teachers `/assign /status
  /here /cover`; parents `/digest /quiet`.

- **Test setup (done).** Bot `@hallpass_aibot`, privacy mode disabled. Two forum supergroups, "Hallpass 7-B" and
  "Hallpass 8-A", with the bot as admin (delete messages, pin, manage topics, invite links). Their chat ids are in
  `.env` as `TELEGRAM_TEST_CHAT_7B` / `TELEGRAM_TEST_CHAT_8A`. Token and webhook secret are in `.env` at the main
  checkout (`~/Desktop/VS_Code/hallpass/.env`); copy it to `apps/app/.dev.vars` in your worktree. No webhook is
  set yet, so updates queue on Telegram's side until `scripts/telegram-setup.ts` runs.

## 4. Features, by stakeholder

### Students
- `/mywork`: due soon, what the teacher said, one tap "I'm on it", "Stuck", "Submit".
- Submit by photo, PDF, voice note or text. Voice and handwriting are read; the receipt says what was understood.
- Stuck flow: the bot asks one question to pin the problem, then tells the teacher with that context. The
  student is told who knows and stops getting nagged.
- Workload view on the web dashboard: a week strip showing what is due when, across subjects.

### Teachers
- **Morning briefing** DM at 07:30: today's periods and rooms, who is blocked, approvals waiting, cover duties.
- Create assignments by forwarding a PDF/photo of the brief or by typing; review the parsed fields with source
  quotes highlighted; answer the bot's questions; approve with one tap.
- **Homework collision warning**: "7-B already has 3 things due Thursday. Move to Friday?" before publishing.
- Class board: live columns (assigned / in progress / blocked / submitted / needs revision / done).
- Feedback from Telegram: reply to the submission message with text or voice; bot asks "revision or complete?".
- `/here Lab 2` or share location to check in for the tracker; `/cover` to report absence.

### Parents / guardians
- Opt in once; choose language (English, Hindi, Kannada, Tamil, Marathi, Bengali) and digest time.
- **Weekly digest** in plain words: done, pending, anything the teacher flagged. No grades unless policy allows.
- Escalations only when policy says so, with one-tap "Seen" that the teacher can see.
- `/quiet` for exam weeks or travel. Parents never see other children, other names, or class chatter.

### Management (admin / coordinator)
- **School pulse**: overdue heat map by class and subject, blocked count, teacher load, parse approvals waiting.
- **Teacher tracker map** (section 5) and **cover desk**.
- Policy editor (quiet hours, ladder, channels, approvals) with versions; each reminder records the version used.
- Audit timeline and trace view per correlation id, with a "Why did this happen?" summary.
- Agent pause switch and model cost meter per day.

## 5. Teacher tracker (map)

Where is each teacher right now, and where will they be next?

- **Map** is the school's own floor plan, not a street map: buildings and rooms drawn as SVG from `rooms`
  (x, y, w, h per floor). Teachers are avatars in rooms; a floor switcher; a time scrubber (now, +1 period,
  any time today) that replays the timetable.
- **Position source, in order**: fresh check-in (`/here Lab 2`, web tap, or opt-in Telegram live location
  matched to the nearest building) -> timetable slot for that time -> "unknown". Every avatar shows its source
  and age ("checked in 4 min ago", "per timetable").
- **Statuses**: in class, free, on duty, off campus, on leave. Colour and shape both carry the status.
- **Cover desk**: a teacher sends "I'm sick today" (`leave_request`). The agent lists their slots, ranks free
  teachers by same subject, same building and least cover this week, and proposes a cover plan. The
  coordinator approves with one tap; cover teachers and the class group are told.
- **Ask it**: "Where is Ms. Rao?" in Telegram returns room and until when, only for staff and admins.
- **Privacy**: tracking only during the school's duty hours; live location is opt-in per teacher and stored
  as a building/room match, not raw coordinates; students and parents never see the map.

## 6. Ownership and boundaries

Four engineers work in parallel. Stay inside your folders. If you need a change in someone else's area,
message the CTO session, do not edit it yourself.

| Seat | Owns |
|---|---|
| UI | `apps/app/src/**` (all React), `apps/app/index.html`, `apps/app/public/**` |
| Backend | `apps/app/worker/api/**`, `packages/db/src/schema/core.ts`, `packages/db/src/schema/tracker.ts`, `apps/app/seed.sql`, auth |
| Distributed Systems + Red Team | `apps/app/worker/{channels,jobs,live}/**`, `apps/app/worker/index.ts`, `packages/channels/**`, `packages/db/src/schema/ops.ts`, `apps/app/wrangler.jsonc`, `tests/security/**`, `docs/threat-model.md` |
| AI | `packages/ai/**`, `packages/db/src/schema/ai.ts`, `evals/**` |
| CTO | `packages/core/**` (contracts), `docs/**`, root config, Telegram bot setup, integration |

Contracts in `packages/core` (Envelope, IntentResult, `can()`, state machines) change only through the CTO.

**API contract**: Backend publishes request/response types in `apps/app/worker/api/types.ts`; UI imports
them. Until an endpoint exists, UI mocks against those types in `apps/app/src/mocks/`.

**Tenancy rule**: no worker code queries D1 directly for school data. Use `repo(db, actor)` from
`apps/app/worker/api/repo.ts`, which injects `school_id` and calls `can()`. Red Team writes tests that
try to break this.

## 7a. Gateway, TLS and durability

### Gateway and TLS
- **Edge and TLS**: Cloudflare's edge terminates TLS 1.3 with managed certificates (on `*.workers.dev` now, a custom
  domain later). HTTP is redirected to HTTPS; HSTS on the custom domain. Nothing else terminates TLS.
- **API gateway is the Worker itself**: one Hono app with middleware in this order: correlation id -> security
  headers -> rate limit (`RATE_LIMIT` binding) -> session auth -> zod validation -> handler -> `onError`.
  No separate gateway product; adding one would be a second place to get auth wrong.
- **Inbound webhooks**: Telegram only calls HTTPS URLs and sends `X-Telegram-Bot-Api-Secret-Token`; we compare it
  in constant time and reject before parsing. Same pattern for WhatsApp (`X-Hub-Signature-256`) later.
- **Outbound**: Telegram Bot API and OpenRouter over HTTPS from the Worker. Model traffic goes through
  **Cloudflare AI Gateway** (logs, caching, retries, model fallback, spend limits).
- **Internal**: D1, R2, Queues, Durable Objects, Workflows and Workers AI are bindings. Those calls never cross the
  public internet and need no TLS, keys or CORS of ours. Secrets live in Worker secrets (`wrangler secret put`),
  `.dev.vars` locally.
- **Browser**: same origin as the API, so no CORS. Session cookie `HttpOnly; Secure; SameSite=Lax`; CSRF check on
  state-changing requests (Origin header).

### No lost data: the write path
1. **Persist before acknowledging.** The webhook writes `inbound_messages` to D1 first. Only then does it return
   200. If D1 fails, return 5xx: Telegram keeps the update and retries. A 200 always means "stored".
2. **Enqueue after persist.** If the queue send fails after the row is written, the row stays `received`.
   The **reconciler** cron (every minute) re-enqueues rows stuck in `received` or `processing` past a timeout,
   and `outbox` rows stuck in `pending`. Nothing depends on a queue message alone.
3. **Idempotent consumers.** Queues deliver at least once. Every consumer step is keyed (provider message id,
   outbox `idem_key`, reminder `(work_item, rule, slot)`, proposal state guard), so a redelivery is a no-op.
4. **One state change = one D1 batch.** Domain update + `audit_events` row + `outbox` row go in a single
   `db.batch()` (atomic). Never send a message, then write state; write state with an outbox row, then send.
5. **Retries and dead letters.** Queue retries with backoff (`max_retries` 5 inbound, 8 outbox), then the DLQ.
   DLQ items show on the admin dashboard with a "retry" button; nothing fails silently.
6. **Long flows** (parse -> approve -> commit) run as Workflows: each step's result is persisted and retried;
   a crash resumes at the last finished step.
7. **Files** go to R2 (11 nines durability) under their sha256 before any row references them.
8. **Backups**: D1 Time Travel gives point-in-time restore (30 days on the paid plan). Restore steps go in
   `docs/runbook.md`.

### Error handling rules (every seat)
- Never swallow an error. Catch only to add context, convert to a typed error, or decide a retry.
- Typed errors from `packages/core`: `ValidationError` (400), `AuthError` (401), `ForbiddenError` (403),
  `NotFoundError` (404), `ConflictError` (409), `RateLimited` (429), `UpstreamError` (502, retryable).
- Hono `onError` returns `application/problem+json` with `correlationId`, never a stack trace or PII.
- Queue consumers: on a retryable error `msg.retry()`, on a permanent one mark the row `failed` with the reason
  and `msg.ack()`. Never let a poison message loop forever.
- Every external call (Telegram, OpenRouter, Workers AI) has a timeout, bounded retries with jitter, and a
  fallback or a clean `failed` state with an audit event (`model_failure`, `send_failure`).
- Structured JSON logs with `correlationId`, `schoolId`, `action`, `outcome`; no names, phone numbers or
  message bodies in logs.
- Every failure the user would care about produces a visible state: a dashboard flag, a reply in chat
  ("I couldn't read that file, could you send it as PDF?"), or an audit event.

## 7b. Code review

- Every seat reviews its own work with a **review subagent** before each push of non-trivial code (new logic,
  money/auth/security, data writes, queues), and runs a deeper review (correctness, error paths, idempotency,
  performance, dead code) at the end of each milestone. Use `/code-review` or a fresh subagent given only the
  diff and this plan, not your own conclusions.
- Fix what the review finds before pushing. Note anything deliberately left in the commit body.
- Red Team reviews other seats' pushes for security and data-loss paths and sends findings to the CTO session.
- The CTO session reviews `main` at each milestone and sends fixes to the owning seat.

## 7. Git rules

- Push straight to `main` on `origin`, small commits, often (at least every working unit).
- Before every push: `git pull --rebase origin main`, then `pnpm test && pnpm typecheck`, then
  `git push origin HEAD:main`.
- Lockfile conflict: take theirs, run `pnpm install`, continue the rebase.
- Migrations: change your schema file, rebase onto latest main, `pnpm db:generate`, push at once. If two
  migrations collide, delete yours, rebase, regenerate.
- Commit messages: conventional (`feat(tracker): ...`), plain words, written as the engineer on that seat.
  No tool names, no Co-Authored-By trailers.
- Secrets live only in `.env` / `.dev.vars`. Never commit them.

## 8. Milestones

1. **M1 foundation**: auth, school registration, classes, invites, Telegram webhook with dedupe, `/link`,
   `/start <code>`, audit events, role-aware shell.
2. **M2 the scenario**: roster import with duplicate review, brief parse with clarification and approval,
   progress / blocked / submission / feedback in Telegram, live teacher board, reminders with quiet hours,
   wrong-context denial, audit timeline. This is the interview's 8 steps.
3. **M3 ours**: tracker map and cover desk, morning briefing, parent digests in their language, homework
   collision warning, policy Q&A, trace view, threat model and red-team suite.

## 9. Definition of done for the MVP

The 8-step scenario runs end to end on a fresh clone with `pnpm i && pnpm db:migrate && pnpm db:seed &&
pnpm dev`, plus `pnpm tunnel` for Telegram, without touching the database by hand.
