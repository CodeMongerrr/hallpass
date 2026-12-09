# Hallpass — Implementation Note

## Assumptions
Hallpass models one tenant per `school_id`. Accounts are created only by school registration or scoped, single-use, 72-hour SHA-256 hashed invites—self-signup is disabled. Telegram supergroups with Forum Topics handle class-wide announcements and assignment threads (for users 13+), while Telegram DMs, WhatsApp 1:1 chats, and Discord DMs/ephemeral replies handle private student submissions, help requests, and parent digests. Because Cloudflare Free-plan cron triggers were exhausted on the deployment account, a self-rearming `Ticker` Durable Object drives 1-minute reconciliation and 15-minute reminder sweeps.

## Domain & Access Model
The D1 (SQLite/Drizzle) schema (`packages/db/src/schema/core.ts`) captures `schools`, `grades`, `classes`, `users` (`admin`, `coordinator`, `teacher`, `student`, `guardian`), `coordinator_scopes`, `teacher_classes`, `students` (with deterministic `roster_key`), `student_guardians` (explicit opt-in and per-child message pause), `student_groups`, `assignments` + `assignment_targets` (`class`, `group`, `student`), `work_items`, versioned `submissions`, `feedback`, `documents` (`owner_kind` scoped), versioned `policies`, `invites`, `channel_identities`, `class_chats`, and append-only `audit_events`.

Because SQLite/D1 lacks row-level security, every school-scoped query passes through `repo(db, actor)` (`apps/app/worker/api/repo.ts`), which injects `school_id` and enforces a pure policy function `can(actor, action, resource)` (`packages/core/src/policy.ts`) in tenant -> role -> scope (`school`, `class`, `staff`, `self`, `child`) order. Chat identities resolve exclusively from `channel_identities` and `class_chats`, never from message text. Student files posted in class groups are deleted by the bot, acknowledged via DM (`movedToDm`), and audited.

## Parsing Strategy
Models hold zero tools and zero internal IDs (`packages/ai`). Untrusted text is wrapped in nonced `dataBlock` tags and scanned by `detectInjection()`.
- **Documents & Briefs:** Workers AI `toMarkdown` (PDF/DOCX) and vision transcription (`brief.ts`, `roster-image.ts`) extract structured fields (`BriefFields`, `PolicyFields`, `TimetableFields`). Plain code verifies every `sourceQuote` against the source text and turns missing, low-confidence, ungrounded, past-date, or cross-class fields into explicit `ambiguities[]` questions before human approval (`ParseDocument` Workflow / `/api/briefs/:id/approve`).
- **Rosters:** Deterministic CSV/table matching (`roster.ts`) marks rows `exact`, `near`, or `new`; near-matches require explicit human `mergeInto`/`new`/`skip` resolution.
- **Intents:** `classify()` maps inputs to a closed 23-intent enum (`unknown`, `unsafe`, `out_of_scope` included), prompting one-tap clarification below `0.7` confidence, within a `0.1` top-two margin, on role mismatches, or under keyword-rule fallback.

## State Model
Explicit transition tables (`packages/core/src/state.ts`) guard `ASSIGNMENT` (`draft -> pending_approval -> published -> closed | cancelled`) and `WORK` (`assigned -> in_progress -> blocked -> submitted -> revision_requested -> completed`). Overdue status is derived (`isOverdue`), never stored. Domain updates, `audit_events`, and `outbox` rows commit atomically via `db.batch()`.

## Failures Handled
- **Retries & Idempotency:** HTTP writes honor `Idempotency-Key` with body hashing; webhooks dedupe on `(channel, provider_message_id)`; inbound/outbox queue consumers claim leases (`locked_until`), record `provider_message_id` before closing, and park poison messages in DLQ (`/ops/dead`) with safe retry.
- **Reminders & Recovery:** `reminder_decisions` dedupes on `(work_item_id, rule, slot)`, defers messages during quiet hours (`not_before`), re-checks `staleReminder()` before delivery, and enforces WhatsApp's 24-hour window via `WHATSAPP_TEMPLATE`.
- **Model Outages:** OpenRouter calls use Zod validation, one repair turn, fallback model (`gemini-3.5-flash-lite`), and deterministic rule/template fallbacks logged as `model_failure`.

## What I Would Improve Next
1. Wire inbound chat voice notes directly into Whisper (`inbound.ts`) alongside the web `/api/doubts/transcribe` flow, and add per-school runtime `promptVersion` feature flags.
2. Add deep OOXML zip inspection for `.docx` uploads and per-chat rate-pacing buckets for large class broadcasts (`docs/threat-model.md`).
3. Enable `provider.require_parameters` once supported across all configured providers, and add automated browser Playwright checks against staging alongside the Miniflare D1 suite.
