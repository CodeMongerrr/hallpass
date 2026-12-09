# Hallpass demo script (about 10 minutes, staging)

Staging: https://hallpass-staging.joshionchain.workers.dev. Test accounts: admin@, coord@, rao@, riya@, aarav@, sunita@ (all @hallpass.test). Aarav is the student linked on Telegram and WhatsApp. Allow 20 to 60 seconds for chat replies.

1. Teacher (rao): Academic work > new work. Publish. The class group and linked students get it in chat.
2. Student on Telegram: send /submit, tap a work, send a typed answer or PDF. Receipt shows the attempt and a link.
3. Same on WhatsApp: /submit, Choose, send. Same receipt.
4. Teacher: open the submission on the web. The chat hand-in is there with its attempt number.
5. Teacher: give feedback or ask for revision. The student gets it in chat within a minute.
6. Reminders: Overview shows overdue work. Open an assignment > Reminders to see the rule, the slot and the decision. A pending reminder in the queue is sent at its scheduled time.
7. Access denials: signed in as riya, open /admin or /teacher. It sends her to /student. A guardian sees only the plain status, never feedback text.
8. Audit trail: admin > Operations > Activity lists who did what, with outcome (ok or denied) and time. Show the hand-in, the feedback and the denied page.
9. Admin: Operations health shows deliveries accepted, failed and dropped.
10. Failure case: a tap that cannot be handled sends "didn't go through, please resend" instead of staying silent.

Tests behind each step: tests/security/handin-chat, reminders, reminder-review, routes, identity, whatsapp, ops-health; apps/app/worker/api/http.test.ts for feedback and audit.
