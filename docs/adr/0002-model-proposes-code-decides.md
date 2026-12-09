# ADR 0002: Model Proposes, Deterministic Code Authorizes and Commits

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

Uploaded assignment briefs, rosters, policies, and chat messages are untrusted inputs that frequently contain missing fields, ambiguous dates ("Friday", "agle Somvar", `03/04`), poor scans, or prompt-injection attempts. Giving an LLM direct database tools or letting it mutate assignments, rosters, or notifications directly would create security, correctness, and auditability risks.

## Decision

1. **No tools on any model call.** Every call through `@hallpass/ai` (`packages/ai/src/client.ts`) uses structured JSON output (`zod` + strict JSON schema conversion) with zero tool bindings and zero internal permission/database IDs.
2. **Untrusted text isolation and quote verification.** Inputs are wrapped in `dataBlock` tags with per-call nonces (`packages/ai/src/prompts`) and scanned by `detectInjection()` (`packages/ai/src/injection.ts`). Document extractors (`packages/ai/src/extract.ts`, `brief.ts`) must return a `sourceQuote` verified in code against the document text; missing, low-confidence, ungrounded, past-date, or cross-class fields produce explicit `ambiguities[]` follow-up questions rather than silent guesses.
3. **Human-in-the-loop proposals and explicit state machines.** High-impact intents (`NEEDS_APPROVAL` in `packages/core/src/intents.ts`) create persisted `proposals` or `briefs` and wait for an authorized human approval (`can()` check + version/audience-hash concurrency check) before committing via `ASSIGNMENT` and `WORK` transition tables (`packages/core/src/state.ts`).
4. **Observable fallbacks.** Every attempt logs to `ai_runs` (`model`, `promptVersion`, tokens, cost, `ok`, `error`). On model failure, refusal, or budget cap, intent routing falls back to `ruleClassify` (always clarifying, never auto-acting), and parent digests/trace explanations fall back to deterministic templates with a `model_failure` audit row.

## Consequences

- **Pros:** Prompt injection cannot escalate privileges or mutate state; every AI-assisted action is auditable with rationale and `runId`; system remains usable during LLM outages or budget caps.
- **Cons:** Extra review step for teachers on parsed briefs/rosters (mitigated by inline Telegram/web Approve buttons and direct edit flows).
