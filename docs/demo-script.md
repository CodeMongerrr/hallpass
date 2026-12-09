# Hallpass demo script (10 to 11 minutes)

Follows the assignment's minimum live scenario, in its order. Staging: https://hallpass-staging.joshionchain.workers.dev. Reset first (`POST /ops/demo/reset`), then check the 20 s to 60 s chat delay before recording: send /submit once so both bots are warm.

Accounts (all @hallpass.test, one shared test password): admin, coord, rao (teacher), riya and aarav (students), sunita (guardian). Aarav is linked on Telegram and WhatsApp.

## 0:00 Opening (30 s)
Say: "Hallpass runs school operations from the chat apps students already use, with a web app for staff. The model only proposes; deterministic rules and a person decide. I'll walk the scenario: register, parse a document, intent handling, reminders, a submission, feedback, an access denial, and the audit trail."
Show: the landing page, then the sign-in page.

## 0:30 Registration and roles (1 min)
Do: Register a school (or show the registered one), open Settings, create two classes, invite a teacher, two students and a guardian. Show an invite link with its expiry.
Say: "Invites are short-lived and scoped to one school, class and student, so a code cannot be reused across classes. Chat accounts must be linked through that code before any sensitive action."

## 1:30 Roster with an ambiguous row (1 min)
Do: People > Roster. Upload the roster file that has a duplicate and a missing guardian. Resolve one row, approve.
Say: "The parser extracts rows with confidence notes. Duplicates and gaps stop at review. Nothing is created until a person approves."

## 2:30 Assignment brief, follow-up, approval (1.5 min)
Do: As Ms. Rao, upload an assignment brief with no due date. Show the extracted fields, the follow-up question, answer it, approve. Publish.
Say: "The model's output is a proposal, validated against a schema. A missing due date triggers a question, never a guess. Instructions inside a document are treated as text, not commands, which the injection tests cover."
Show: the class group and Aarav's DM receive the new work.

## 4:00 Progress and blocked, live dashboard (1 min)
Do: On Telegram as Aarav: "I'm stuck on angles". On WhatsApp: send "My work". Keep the teacher dashboard open beside it.
Say: "Intent is classified into a fixed set, with a safe fallback for unknown or unsafe messages. The teacher view updates live over a WebSocket, no refresh."

## 5:00 Reminders (1 min)
Do: Academic work > an assignment > Reminders. Trigger the manual run. Point at the decisions: silent student reminded, blocked student not nagged, submitted student skipped, quiet hours respected.
Say: "Each decision is stored with the rule, the slot and the policy version, so a wrong reminder can be explained. The scheduler is restart-safe because every send has a fixed key."

## 6:00 Submission and feedback (2 min)
Do: On Telegram: /submit, tap a work, send a typed answer; show the receipt with the attempt number. Repeat once on WhatsApp ("Choose" list). Open the submission as Rao, ask for a revision with a note. Show it arrive in Aarav's chat. Then send a second attempt and mark it complete.
Say: "A tapped button, a retry or a redelivered webhook never creates a second submission: the same file or message maps to one attempt. Assignment and submission states follow an explicit table, so complete cannot jump back to assigned."

## 8:00 Access denial (45 s)
Do: As Riya open /admin or /teacher: she is sent to her own page. As Sunita (guardian) show the plain status with no feedback text. As Rao try another teacher's class.
Say: "Authorization is checked on the server for every school, class and student scoped call. The UI hiding a link is a convenience, not the control."

## 8:45 Audit trail (1 min)
Do: Admin > Operations > Activity. Filter for the hand-in, the feedback, the denial, a model failure.
Say: "Every important action records who, what, which resource, outcome and a correlation id, so I can explain what happened without opening the database. Logs avoid student and guardian personal data."

## 9:45 Close (45 s)
Say: "Known limits: WhatsApp messages after 24 hours need approved templates; chat delivery has 20 to 60 s latency; model spend has a per-school daily cap. Next I would add per-document retrieval for policy questions and trace views across channel, intent, action and notification."

## Failure case to mention if asked
A tap that cannot be handled sends "didn't go through, please resend" instead of staying silent; failed model calls park the message with a clear reply and a retry on the dashboard.

## Evidence for each step
tests/security: handin-chat, reminders, reminder-review, routes, identity, whatsapp, ops-health, outbox. apps/app/worker/api/http.test.ts for feedback, access and audit. evals/ for intent and brief parsing.
