# AI harness: contract for the Worker side

Owner: AI engineer. Code in `packages/ai/src`, evals in `evals/`. The model proposes; `can()` and the
approval flow decide. Nothing from a model reaches state without schema validation.

## Setup

```ts
import { createHarness, d1RunSink } from "@hallpass/ai";
import { db } from "@hallpass/db";
const h = createHarness(env, { sink: d1RunSink(db(env.DB)) });
```

| Env | Needed | Notes |
|---|---|---|
| `OPENROUTER_API_KEY` | yes | Without it: intents route on keyword rules and always ask; other tasks throw `ModelNotConfigured`. |
| `MODEL_FAST`, `MODEL_SMART` | yes | `anthropic/claude-haiku-5.5`, `anthropic/claude-sonnet-5.5` |
| `MODEL_FALLBACK` | no | Default `google/gemini-3.5-flash-lite` |
| `AI_GATEWAY_URL` | no | `https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/openrouter`. Direct OpenRouter is the last fallback. |
| `AI_GATEWAY_TOKEN` | no | Only for an authenticated gateway. |
| `AI`, `VECTORS` | bindings | `VECTORS` may be absent in local dev (see Policy Q&A). |

## AI Gateway settings

Logging is **off**: student messages must not sit in a third-party log; `ai_runs` is our record.
- In the dashboard: Logs → collect logs **off**, caching **off**. Keep analytics, rate limiting and the spend limit on.
- The client also sends `cf-aig-collect-log: false` and `cf-aig-skip-cache: true` on every gateway request, so a
  dashboard change cannot turn prompt logging or caching back on by accident. D1 already caches insights and translations.
- A gateway block (DLP, guardrails) ends as a refusal. Direct OpenRouter is used only when the gateway is down, never
  to get around a block or a gateway rate limit.

## Calls

| Call | Returns |
|---|---|
| `h.classify(envelope, { role, openAssignments: [{id, title, topicId?}], classLabel?, now?, timezone?, promptVersion? })` | `Classification` |
| `h.classifyVoice(envelope, audioBytes, ctx)` | `Classification & { transcript }` (Whisper, then classify) |
| `h.extract(file, "brief" \| "policy" \| "timetable", { now, timezone?, knownClasses, actorClasses? }, meta)` | `{ kind, fields, ambiguities, injection, promptVersion, model, runId, text }` |
| `h.parseRoster(csv, knownClasses, meta)` and `matchRoster(rows, existing)` | rows + issues; matches `exact` / `near` / `new` (near is never merged) |
| `h.indexDocument({ schoolId, docId, kind, text }, { correlationId })` | `{ chunks, truncated, status: "indexed" \| "not_indexed" }` |
| `h.answerPolicy(question, { schoolId, correlationId, promptVersion? })` | `{ found, status: "answered" \| "not_found" \| "not_indexed", answer, quote?, docId?, chunkId?, promptVersion }` |
| `h.parentDigest({ language, childName, items, now, timezone?, classmates? }, meta, { spentTodayUsd, dailyCeilingUsd?, deadlineMs? })` | `{ text, source, grounded, unsupported, language, promptVersion, model }` (see Parent digest) |
| `h.explainTrace(events, { correlationId, schoolId?, timezone?, deadlineMs? })` | `{ text, source, grounded, unsupported, promptVersion, model }` (see Why did this happen) |
| `h.explainCoverPlan({ absentTeacher, slot, candidates }, { correlationId, schoolId? })` | `{ text, source, grounded, unsupported, promptVersion, model }` (see Cover plan) |
| `h.generate(kind, input, meta)` | `{ text, source, grounded, unsupported, promptVersion, model }` for `morning_briefing`, `parent_digest`, `stuck_followup`, `why_summary`, `cover_plan` |

`meta` is `{ correlationId, schoolId?, promptVersion? }`.

### Classification

```ts
{ result: IntentResult, alternatives, decision: "act" | "clarify",
  clarify?: { question, options: [{ intent, label }] },
  warnings: ("private_in_group" | "role_mismatch" | "possible_unsafe" | "possible_injection" | "model_not_configured")[],
  promptVersion, model, runId? }
```

- `decision` is made in code: below `MIN_CONFIDENCE`, a second choice within 0.1, a keyword-rules answer, or a
  `role_mismatch` all give `clarify`. A model `unsafe` always acts; a rules `unsafe` asks and adds `possible_unsafe`.
- `clarify.options` only lists intents the sender's role can make, plus "Something else". Send as inline buttons.
- `private_in_group`: personal content in a class group. Move it to DM.
- `possible_unsafe` / `possible_injection`: not acted on as unsafe, but show it to a teacher or admin.
- `model_not_configured`: the key is missing or rejected and routing fell back to rules. Alert the admin.
- Store `result.rationale`, `promptVersion` and `runId` with the proposal. `can()` still decides permission.

### Extraction

Every field is `{ value, confidence, sourceQuote }`. `ambiguities[]` is `{ field, reason, question, quote? }`, with
reason one of `missing`, `low_confidence`, `quote_not_found`, `unknown_class`, `not_your_class`, `past_date`,
`bad_date`, `bad_value`, `injection`, `truncated`. Store them as the proposal's `ambiguities`; the review screen
asks each question and highlights `quote`. `injection[]` marks instruction-like text for the reviewer.

## Parent digest

```ts
const d = await h.parentDigest({
  language: guardian.locale,          // en, hi, kn, ta; anything else is written in English
  childName: student.firstName,       // the only child named
  items: workItems.map((w) => ({ title, subject, dueAt: iso, state: w.state, teacherNote })),
  now: new Date(), timezone: school.timezone,
  classmates: otherStudentsInClass.map((s) => s.name), // never sent to the model; used to block names
}, { correlationId, schoolId }, { spentTodayUsd: await digestSpendToday(db, schoolId, new Date(), school.timezone) });
// d.text is safe to send; d.source says whether the model or the template wrote it
```

- Code builds the facts: status buckets (overdue, stuck, needs redoing, to do, handed in, done), counts, and
  dates formatted in the guardian's language. The model only phrases them.
- Nothing invented is sent. Each draft is checked in code (numbers including English number words, Latin
  names and words not in the input, grade words, a date next to the wrong item), then by a second model pass
  (`prompts/verify.ts`) that reads Hindi, Kannada and Tamil too. Any finding means one retry, then the
  template, which is built only from the facts. A model outage also sends the template.
- Teacher-written text is filtered first (`teacher-text.ts`), after NFKC, removing invisible characters and
  mapping Cyrillic and Greek lookalikes to Latin. A title or subject is kept only if it is plain Latin or Devanagari text with at most four digits and basic
  punctuation, with no link, phone number, score, spelled-out digits, spaced-out letters ("O T P", "OT P",
  "o_t_p"), credential, payment, contact, grade or instruction wording; otherwise it becomes "an assignment".
  Every Devanagari word must be in a school vocabulary (`HINDI_TITLE_WORDS`: subjects, kinds of work,
  connectives); a block-list for free Hindi text kept leaking. A few English school topics are excused by exact
  phrase ("Pin diagram", "Login page", "A B C"). Kannada and Tamil titles still become "an assignment". A note is dropped whole for any digit, link, credential or grade wording, instruction-like text,
  non-Latin letters, a classmate's name in any case, or a capitalized word that isn't the child, title or subject.
- Every draft is also rejected for a link, phone number, score, credential wording, a classmate's name, letters
  outside Latin and the digest's script, an empty or cut-off reply, or leaving out an overdue, stuck or
  needs-redoing item.
- Spend: `spentTodayUsd` is required (from `digestSpendToday`). At or past `dailyCeilingUsd` (default $1 per
  school per day) the template goes out with no model call. Run one school's digests one after another so each
  sees the last one's spend. After `deadlineMs` (default 30 s) the template goes out and no new model call
  starts; a call already in flight finishes and is discarded.
- With no work items there is no model call.
- When `source` is `"template"`, write a `model_failure` audit event (outcome `skipped`, reason in `unsupported`)
  before sending, so the trace view shows why the parent got the plain version.

## Why did this happen

For the admin trace view. Backend loads the audit events for one correlation id (already filtered by `can()` for
this admin) and passes them in:

```ts
const why = await h.explainTrace(events.map((e) => ({
  at: e.at, id: e.id, actorKind: e.actorKind, actorLabel: roleOf(e.actorId), // a role, or a name this admin may see
  action: e.action, resourceKind: e.resourceKind, outcome: e.outcome, detail: e.detail,
})), { correlationId, schoolId, timezone: school.timezone });
// why.text: a few plain sentences, or the plain timeline when source is "template"
```

- Code builds the facts: up to 30 steps by time (ties broken by `id`), always keeping the first step and every
  step that was not "ok" (the latest 29 if there are more), plus how many steps were left out. Code also names
  the deciding step (the last step of the most serious outcome: denied, then failed, then skipped), so the model
  doesn't guess it; a summary that doesn't name that step's time gets the plain timeline, which marks it.
- `actorLabel` shows only if it is a known role. Actions must be on a fixed list (the `can()` actions plus the
  ones the Worker writes, `KNOWN_ACTIONS` in `messages.ts`); any other action shows as "an action" and the admin
  gets the plain timeline with no model call. Add new audit actions to that list. Resource kinds pass only in
  their plain code form.
  From `detail`, only short code values (no spaces, no Title-case words) under allow-listed keys (reason, rule,
  state, status, intent, count, attempts, channel, kind, policy, slot) are kept. Free text, names, ids, contact details and long numbers never reach the prompt or the timeline.
- If any event carries instruction-like text, the plain timeline is returned without a model call.
- Drafts go through the same checks as digests (numbers, unknown names, second-pass check); any finding means
  the plain timeline. 20 s deadline. No spend ceiling: an admin asks for one trace at a time.

## Cover plan

For the cover desk. Backend ranks (`CoverRequest.candidates`, best first); this explains the ranking in one or
two sentences and never re-ranks:

```ts
const why = await h.explainCoverPlan({
  absentTeacher: teacherName, slot: { start: slot.start, end: slot.end, subject: slot.subject, className, roomName },
  candidates: req.candidates.map(({ name, sameSubject, sameBuilding, coversThisWeek }) => ({ name, sameSubject, sameBuilding, coversThisWeek })),
}, { correlationId, schoolId });
// "Mr Iyer is suggested for 10:00-10:40 (7-B) ahead of Ms Khan because Mr Iyer teaches the same subject. ..."
```

- Code writes the sentence; there is no model call. The facts are two teachers and three yes/no reasons, so a
  model could only add risk (re-ranking, swapped reasons).
- It names only what puts the first pick ahead of the second; equal reasons say so ("equally suited; X is
  listed first"). A count that isn't a whole number from 0 to 99 is left out, never shown as 0.
- Names and the class label go through the title filter; a name that fails it reads "the first choice" or
  "the second choice". Times outside HH:MM read "this period".

## Style

Messages read like a person wrote them, without an extra model call (`style.ts`, plan decision 8).

- `STYLE_RULES` (no dashes, no filler words, no stock openers or sign-offs, short sentences) are in every
  generator prompt from prompt set v4.
- `style(text)` runs on every checked model draft before it is sent (digests, "why" summaries; insights next):
  dashes between words become commas (ranges like 10:00-10:40 stay), stock sentences ("I hope this helps",
  "feel free to reach out") and openers ("Additionally,") go, a repeated closer is said once, quotes are made
  straight. List layout is kept line by line.
- A fact check compares numbers, capitalized names and titles, non-Latin words and quoted references before
  and after. On any difference the unstyled text is sent instead.

## Classroom understanding

Per assignment, for the teacher's Understanding panel (plan decision 5). Backend gathers the evidence; the ticker
batch (Distributed Systems) calls this when the evidence changed:

```ts
const insight = await h.assignmentInsight({
  assignmentId, schoolId, assignmentTitle,
  students: roster.map((s) => ({ id: s.id, name: s.name })),
  evidence: [ // doubts, doubt messages, blocked work, revision feedback, late or missing submissions
    { id: doubt.id, studentId, kind: "doubt", questionRef: "Q3", text: doubt.body, by: "student", at },
    { id: msg.id, studentId, kind: "doubt_message", text: msg.body, by: "teacher", at }, // a reply never confirms
  ],
}, { correlationId, cache: d1InsightCache(db) });
// insight.summary, insight.groups: [{ issue, questionRef?, students: [{ id, name }], evidenceIds, basis }]
```

- The model sees students as S1..Sn and evidence as E1..En, never names or real ids. Evidence text has roster
  names, contact details and links removed; text that reads like an instruction is shown as removed.
- Code checks every group: unknown labels are dropped, a student stays only with their own evidence in that group,
  an empty group is dropped, "confirmed" needs every student in the group to have said it in their own words (not a
  teacher's reply or revision note), a question ref must look like "Q3" and be in the group's evidence, and an issue
  with an invented number is replaced. Roster names in any script, contact details and links are removed from
  evidence text. The summary may use only the given counts and existing labels (mapped to names), or a plain summary
  from the checked groups is used. Then `style()`.
- Cached in `assignment_insights` by a hash of the evidence, the roster entries of the students in it (a rename or a
  student leaving regenerates), the title and the prompt version: unchanged evidence returns
  the stored insight with no model call and logs an `ai_runs` row with `cache_hit = true`.
- Haiku (fast tier), up to 200 evidence items (newest), schema-validated.

## Translate (parent portal)

The parent portal's Translate control: teacher-written values only (titles, notes, feedback). Fixed UI words come
from a static dictionary in the app.

```ts
const out = await h.translateValues(texts, guardian.locale, { correlationId, schoolId, cache: d1TranslateCache(db), keep: [childName, teacherName] });
// out[i]: { text, source: "cache" | "model" | "original", reason? } — show out[i].text in place of texts[i]
```

- Languages: hi, kn, ta, mr, bn. Anything else returns the English text.
- Each text first goes through the teacher-text filter (`safeTeacherText`): links, phone numbers, scores,
  credential, payment or instruction wording are never translated; the English stays.
- Cached in `translation_cache` by `(sha256(normalized text), lang)`, shared by every school, so a text is
  translated once ever. A page view where everything is cached makes no model call and logs an `ai_runs` row with
  `cache_hit = true`.
- Misses go to Haiku in one batched call per page view (up to 50 texts a call), schema-validated.
- Every translation must keep every digit run, every capitalized name, date or code word (and any `keep` name)
  exactly as written, add no number, be in the target script, keep a sane length, and carry no link, credential or
  instruction wording. Otherwise the English text is shown and nothing is cached.

## Errors

| Error | When | Worker does |
|---|---|---|
| `UpstreamError` (502, retryable) | Model or Workers AI still failing after timeout, jittered retry, fallback model and direct path | `msg.retry()`; after the last retry the proposal goes to `failed` with a `model_failure` audit event |
| `ModelNotConfigured` (503, not retryable) | No key, key rejected (401) or out of credit (402) | Mark `failed` at once with `model_failure`; tell the admin |
| `ValidationError` (400, not retryable) | Unreadable file (toMarkdown error), or the provider refused the request (403) | Mark `failed`; reply "I couldn't read that file, could you send it as PDF?" or a plain refusal |

`ModelNotConfigured` lives in `packages/ai` for now; it extends the core `AppError`, so `toProblem` and
`isRetryable` already handle it.

Every model and Workers AI attempt writes one `ai_runs` row (task, model, prompt version, tokens, cost, latency,
ok, error kind). No message text, names or response bodies are stored or logged.

## Policy Q&A and Vectorize

Vectorize does not run in local dev. Without the `VECTORS` binding (or if a query fails), `answerPolicy` returns
`status: "not_indexed"` with a plain reply instead of throwing, and `indexDocument` returns `status: "not_indexed"`.

On first deploy:

```bash
wrangler vectorize create hallpass-docs --dimensions=1024 --metric=cosine
wrangler vectorize create-metadata-index hallpass-docs --property-name=schoolId --type=string
```

Embeddings are `@cf/baai/bge-m3` (1024 dims, multilingual). Every query is filtered by `schoolId`, and results
from another school are dropped again in code. Chunk ids are `docId:0..N-1`, capped at 500 (`truncated: true`
when a document is longer; show that to the uploader). Re-indexing deletes the old trailing chunks.

## Prompt versions

Prompt sets are files in `packages/ai/src/prompts/` (`v1` to `v4`; default `v4`, which adds the style rules). `verify.ts` is the
grounding check for messages, versioned on its own. A school's `prompt_version`
setting picks one; unknown values fall back to the default. Wording changes go in a new file, never an edit.

## Evals

- `pnpm eval`: offline (keyword rules and fixtures). It also runs inside `pnpm test`. It checks the pipeline,
  not model quality.
- `HALLPASS_LIVE_EVAL=1 pnpm eval --real [--prompt=v1]`: OpenRouter, about $0.09 a run, stopped at `HALLPASS_LIVE_BUDGET_USD`
  (default 0.25). Refused without the flag. Results go to `evals/results/` with `stage` set (see docs/TESTING.md).
- Golden sets: `evals/messages.json` (parent digests in four languages, each with a good draft and an invented
  one; the run fails if one invented draft would be sent), `evals/intents.jsonl` (67 messages: English, Hinglish, Hindi, unsafe, out of scope, wrong
  context) and `evals/briefs.json` (9 briefs with missing, ambiguous and injected fields).
