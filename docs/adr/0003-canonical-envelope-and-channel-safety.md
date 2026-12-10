# ADR 0003: Canonical Message Envelope and Wrong-Context Channel Safety

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

School operations span public/group class channels (Telegram supergroups with forum topics, Discord servers) and 1:1 private channels (Telegram DMs, WhatsApp Cloud API, Discord ephemeral replies/DMs). Each platform has distinct webhook auth, media download rules, retry behavior, and privacy constraints (e.g., WhatsApp's 24-hour customer-service window and template requirement).

## Decision

1. **Canonical `Envelope` at the gateway** (`packages/core/src/envelope.ts`): Telegram, WhatsApp, and Discord adapters (`packages/channels`) verify platform signatures in constant time (`X-Telegram-Bot-Api-Secret-Token`, `X-Hub-Signature-256`, Ed25519), normalize updates into one `Envelope` shape, and persist to `inbound_messages` (`ON CONFLICT(channel, provider_message_id) DO NOTHING`) *before* returning `200` and enqueueing to `hallpass-inbound`.
2. **Identity and school resolution comes only from stored links.** `channel_identities` (`channel + channel_user_id -> user_id, school_id`) and `class_chats` (`channel + chat_id -> school_id, class_id`) determine who is speaking and where; message text never sets identity or tenancy. Unlinked users receive onboarding prompts only and their message text is scrubbed after handling.
3. **Outbox durability and WhatsApp 24-hour compliance** (`apps/app/worker/channels/outbox.ts`): Every outbound message is written to `outbox` with a unique `idem_key` before enqueueing, claimed with a `locked_until` lease, and stamped with `provider_message_id` immediately on send. Reminders re-check `staleReminder()` right before delivery. WhatsApp checks the last inbound timestamp; past 24 hours, it sends an approved template (`WHATSAPP_TEMPLATE`) or fails clearly instead of attempting free-form text.
4. **Wrong-context protection:** Student files posted in a class group are deleted by the bot (`movedToDm`), acknowledged privately via DM, and audited (`submission.moved_to_dm`). Personal intents (`PRIVATE_INTENTS`) and replies are forced to private DMs.

## Consequences

- **Pros:** Core routing, intent handling, and reminders are channel-agnostic; webhook retries and queue redeliveries are idempotent; students' private submissions and guardian updates never leak into class groups.
- **Cons:** Telegram Bot API lacks an idempotency key, leaving a tiny single-resend window if the Worker crashes after Telegram accepts a message but before D1 writes `provider_message_id` (documented in `docs/threat-model.md`).
