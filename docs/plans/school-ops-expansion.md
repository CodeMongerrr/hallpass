# School operations expansion: architecture and UX plan

Status: for CodeMongerrr's review. Nothing here is built yet. Source: the "Product Expansion and Implementation
Mandate" (attendance, classroom understanding, AI tests, doubts, one source of truth, lean navigation, cost).

## 1. Audit: what exists today (main at 0810853)

| Area | Exists | Gap |
|---|---|---|
| Roles | `admin`, `teacher`, `student`, `guardian` in `packages/core/src/policy.ts`; `can()` with tenant, role, relationship checks | No `coordinator` role; the seeded coordinator is an admin |
| Teacher presence | `teacher_checkins` (location, with `on_leave`, `off_campus` statuses), `cover_requests`, cover ranking, tracker | No teacher attendance record (an HR fact, not a location) |
| Student attendance | none | Everything |
| Academic work | `assignments`, `assignment_targets`, `work_items` (state machine incl. `blocked` + `blocked_reason` text), `submissions` (numbered attempts), `feedback` | No difficulty view; "blocked" is one free-text field per work item |
| Doubts | `blocked_help` intent sets a work item to `blocked`; Telegram forum topic per assignment | No doubt entity, no conversation, no lifecycle, no scheduling |
| Documents | `documents` (R2, sha256-unique per school), Workers AI `toMarkdown`, brief extraction into `proposals` | Extracted text is not stored for reuse |
| AI | One client (`packages/ai/src/client.ts`, OpenRouter via AI Gateway, schema-validated, retries, fallback); `ai_runs` logs model, tokens, cost | No cache-hit field; no result cache by input hash |
| Live updates | `SchoolLive` with per-role scoping (#12, #16) | New event types need scoping rules |
| Jobs | `Ticker` Durable Object alarm, minute + quarter-hour jobs (#18) | Place for batched AI work |
| Web app | Pages per role in `apps/app/src/pages/*`, `Shell` nav, about 20 flat routes | Nav grows per feature today |
| Humanizer | The `humanizer` plugin is a prompt-based writing-rules skill, not a runtime library | Must become plain code plus prompt rules |

## 2. Decisions

1. **Coordinator becomes a real role** with an explicit scope: `coordinator_scopes(school_id, user_id, grade_id)`.
   Coordinators manage teachers who teach in their grades. Admin keeps the whole school.
2. **One attendance table, two subjects.** `attendance(id, school_id, subject_kind 'student'|'teacher',
   subject_id, class_id null, date, status present|absent|late|leave, note, marked_by, source web|chat|import,
   supersedes_id, created_at)`. Append-only: a correction is a new row that supersedes the old one; the current
   value is the newest row per (subject, date). Authorization differs per subject kind (separate `can()` actions),
   so the two domains never mix. Daily granularity (how Indian schools take attendance); period-wise can be added
   later with a nullable `slot_id` without a new table.
3. **Teacher attendance drives cover.** Marking a teacher absent or on leave opens `cover_requests` for that day's
   timetable slots (existing ranking). The tracker reads leave from attendance, so `teacher_checkins` stays
   location-only and stops writing `on_leave` (one source of truth).
4. **Doubts are one canonical record.** `doubts(id, school_id, class_id, student_id, assignment_id null,
   question_ref null, document_id null, chapter_ref null, state open|acknowledged|answered|scheduled|resolved,
   scheduled_for date null, scheduled_slot_id null, group_id null, created_at, updated_at)` and
   `doubt_messages(id, doubt_id, author_id, body, file_key null, internal bool, created_at)`. `doubt_groups(id,
   school_id, assignment_id null, title)` lets a teacher group related doubts. Every view (student home,
   assignment detail, teacher inbox, chat) reads the same row; changes broadcast `doubt.changed` through
   `SchoolLive`. The `blocked_help` intent and `/stuck` now create a doubt and set the work item to `blocked`
   with `blocked_doubt_id`; `blocked_reason` is kept read-only for old rows.
5. **Classroom understanding is a cached derivative.** `assignment_insights(assignment_id PK, evidence_hash,
   evidence_count, payload json, model, prompt_version, cost_usd, generated_at)`. Evidence = doubts and doubt
   messages, blocked work items, revision feedback, late or missing submissions. The model sees students as
   `S1..Sn` and evidence as ids, never names; code maps ids back to names, so every named student has evidence by
   construction. Groups carry `evidence_ids` and `basis: confirmed|inferred`. The teacher can open each group's
   source records.
6. **Tests reuse assignments.** `assignments.kind task|test` plus `test_config json` (duration, total marks,
   instructions). New: `test_questions(id, assignment_id, position, type mcq|short|long|true_false|fill_blank,
   prompt, options json, answer json, marks, rationale, source_ref, difficulty)`, `test_answers(work_item_id,
   question_id, answer json, saved_at)` (idempotent upsert, autosave), `test_results(work_item_id PK,
   auto_score, ai_evaluation json, final_score, feedback, state evaluation_pending|ready_for_review|
   changes_required|approved|released, approved_by, released_at)`. Students reach the paper through their
   existing work item; results come only through a repo function that returns nothing unless `state = released`.
7. **Document extraction is cached.** `document_extracts(document_id PK, sha256, markdown_key (R2), sections
   json, extractor_version, created_at)`. Extracted once; tests and briefs reuse it; only selected sections go to
   the model.
8. **Humanized language without an extra call.** Port the humanizer's rules into `packages/ai/src/style.ts`:
   the generation prompt carries the writing rules, then a deterministic pass removes dashes, stock phrases and
   repeated closers. A fact check compares names, counts and references before and after; on any difference the
   un-styled text is used.

9. **Lessons and class notes.** `lessons(id, school_id, class_id, slot_id, date, teacher_id, status
   planned|completed|partial|not_held, topic null, notes_document_id null, asked_at, answered_at)`, one row per
   timetable slot per day, created lazily when the slot ends. A minute after a slot ends, the ticker sends the
   teacher one message (their chat channel or web): "Did 7-B Maths (09:40-10:20) get completed?" with buttons
   Completed / Partly / Not held. Completed or Partly asks for the notes: send a PDF, photo or voice note, or pick an
   approved document. Notes go to the existing `documents` table (owner class) and are shared once to the class
   group's topic and to students' My learning; parents see only that notes were shared. Not held or Partly carries
   the topic to the next lesson. Doubts scheduled "for next lecture" point at a lesson (`doubts.scheduled_lesson_id`
   replaces `scheduled_slot_id`) and are listed in that prompt, so the teacher marks them addressed in the same
   tap. One reminder only, no nagging; no answer by end of day leaves the lesson `planned`, visible on the overview.
10. **UX principles every feature follows.**

| Principle | In practice |
|---|---|
| No forced app installation | Every flow works in chat (Telegram, WhatsApp, Discord) and mobile web |
| One action, one confirmation | Every assignment, message, attendance save and submission gets a clear success or failure reply |
| Minimal teacher effort | One-tap attendance, one-tap lesson completion, no repeated data entry |
| Multilingual by default | English and the school's Indian languages for every message a student or parent reads |
| Voice-friendly | Voice notes accepted for doubts, notes, feedback and check-ins |
| Low bandwidth | Small payloads, compressed uploads, offline-safe saves |
| Accessible | Plain language, readable type, works on inexpensive phones |
| Privacy by default | Parents see only their children; students never see each other's records |
| Notification discipline | Routine activity goes in digests; only important events notify |
| Human control | AI drafts and recommends; people approve anything consequential |

## 3. UX and navigation

Primary navigation stays at 3-5 items per role. New features live inside them as tabs, panels and drawers.

| Role | Primary nav | Where the new features live |
|---|---|---|
| Teacher | Overview · Classes · Academic work · Inbox | Overview: today's classes, attendance not yet taken, open doubts, test results to review. Classes → class page tabs: Roster & attendance (one-tap status per student, "mark all present", corrections) · Progress. Academic work → assignment page: Understanding panel, Doubts tab, submissions; "New test" flow. Inbox: doubts and conversations. |
| Coordinator | Overview · Teachers · Classes | Overview: teacher attendance today, uncovered slots. Teachers: roster with attendance history; marking absent opens cover. Classes: classes affected by absences. Tracker map sits inside Teachers. |
| Admin | Overview · People · Academics · Operations · Settings | Operations: school-wide attendance (filters by grade, class, teacher, date, status; trends), failed deliveries, AI cost. Academics: assignments, tests, results awaiting approval. Settings: policies, integrations. Audit stays under Operations. |
| Student | Home · My learning · Doubts | Home: today's work, upcoming tests. My learning: assignments, tests (take, see released results), feedback. Doubts: raise, follow status. |
| Parent | Home · Children · Updates | Children: per-child status and attendance. No scores until released, no doubts content. |

Mobile: bottom tab bar with the same 3-5 items; attendance roster is a single scrolling list with large status
buttons. Global search (people, classes, assignments) in the header for staff.

## 4. AI calls and cost

| Task | Model | When it runs | Estimated cost |
|---|---|---|---|
| Classroom understanding | Haiku 5.5 | Ticker quarter-hour batch, only when `evidence_hash` changed and at least 3 new evidence items or 24 h since last | about $0.003-0.01 per regeneration |
| Test generation | Sonnet 5.5 | Once per paper on teacher request; single-question regenerate | about $0.05-0.15 per paper |
| Subjective evaluation | Haiku 5.5 (Sonnet for long answers only if Haiku fails validation) | Once per submitted test, batched per student | about $0.005-0.02 per student per paper |
| Objective evaluation, attendance, counts, percentages | none | code and SQL | $0 |
| Humanized style | none | code | $0 |
| PDF extraction | Workers AI `toMarkdown` | once per unique file (sha256) | included |

`ai_runs` gains `cache_hit` and `task` is already there; the admin Operations page shows spend by task.
A per-school daily ceiling (already used by digests) applies to every task.

## 5. Authorization

New `can()` actions: `attendance.student.mark` (teacher: own classes), `attendance.student.view` (teacher:
own classes; student: self; guardian: child; coordinator: scope; admin: school), `attendance.teacher.mark`
and `.view` (coordinator: scope; admin: school; teacher: self view), `doubt.create` (student: self),
`doubt.view` (student: self; teacher: own classes; admin), `doubt.respond`/`doubt.schedule`/`doubt.group`
(teacher: own classes), `insight.view` (teacher: own classes; admin), `test.create`/`test.publish` (teacher:
own classes), `result.review`/`result.release` (teacher: own classes), `result.view` (student: self and only
when released; guardian: child, released only). Every action audits; corrections, score changes, approvals and
releases are append-only audit events.

## 6. Phases, owners and tests

**Before Phase 1:** finish v0.2.0, which means the 8-step scenario run on staging.

| Phase (version) | Backend | Distributed Systems | AI | UI |
|---|---|---|---|---|
| 1 (v0.3.0): attendance, doubts, understanding, coordinator, lessons and notes | coordinator scope, attendance API, doubts API, lessons and notes API, insight read API | `/stuck` and forum questions create doubts; lesson-end prompt and notes sharing in chat; live events; ticker batch for insights | insight generator (pseudonymised evidence), `style.ts` humanizer layer | class roster attendance, coordinator portal, admin attendance, doubts inbox and student doubts, understanding panel, lesson completion and notes |
| 2 (v0.4.0): tests | tests, answers, results, release gate, document extracts | autosave and offline-safe answer endpoint, test delivery in chat | question generation with grounding check, per-question regenerate, subjective evaluation | test builder, student test runner (offline-safe), review and release screen |
| 3 (v0.5.0): navigation, cost | cost reporting | low-bandwidth tuning | caching review | navigation consolidation, mobile tab bar, global search |

WhatsApp moves to v0.6.0 and launch (landing page, production bots) to v0.7.0.

Tests per phase follow section 10 of the mandate: authorization denials for every new action, append-only
corrections, evidence-backed insight groups and no regeneration on unchanged evidence, every question type,
release gate enforced at the repo level, duplicate submits, one doubt record seen consistently from every view,
and per-role navigation.
