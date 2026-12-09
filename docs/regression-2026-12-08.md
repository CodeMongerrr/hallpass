# Live regression, staging = prod v0.2.0 (d6d6b5b), 2026-12-08 ~23:00 IST
## Admin (web, Chrome, 1470px)
- PASS Overview: stats, overdue heatmap, who's stuck, teacher load render with seed data
- PASS People: 7-B join code, roster, invite buttons
- PASS Academics: 7 assignments with due/overdue/stuck/to-mark
- PASS Staff map: floors, timeline, outside-hours message
- FAIL Operations > cost meter: "isn't connected yet" (no GET /api/costs)
- FAIL Settings: "policy editor isn't connected yet" (no /api/policies; PR #60 open)
- FAIL Audit: raw JSON + internal ids shown ("usr_admin: {...}") (PR #62 / #73)
- NIT Academics: "1 students"
- NIT Operations tabs not exposed as links/tabs to accessibility tree
- INFO Attendance: 0 marks (no data on staging)
- PASS no console errors
## Teacher (web, rao@)
- PASS Overview: today's 3 periods, counters, lesson prompt
- PASS Lesson completion: Completed + topic saved, card shows "Saved", count 3 -> 2 (save took ~5 s)
- PASS Classes, Academic work list, Inbox (stuck item shown)
- PASS New assignment: published "Equivalent fractions practice" to 7-B, shows in list with 0/2 done (~9 s)
- FAIL P0 Publish from web sends nothing to chat: transitionAssignment creates work items but enqueues no class topic and no student DMs (no outbox row), although the form says "A topic opens in the 7-B Telegram group. Each student gets a DM" (repo.ts createAssignment/transitionAssignment)
- NIT New assignment defaults Subject to Science for a Maths teacher
## Telegram (desktop app, account linked as admin, @hallpass_aibot)
- FAIL P0 7-B Telegram group is not linked on staging (class_chats has telegram only for cls_8a), so 7-B posts cannot land
- FAIL P0 "/mywork" (suggested by the bot itself) -> "I didn't catch that": no my-work intent/handler exists; "My work" button same
- FAIL "School status" button (admin menu) -> "I didn't catch that"
- FAIL "/status" not understood; admin told to "Try /mywork" (a student command); "a admin" grammar
- PASS /as riya persona switch replies "Testing as Student Riya (7-B)"
- PASS replies arrive in 6-10 s, inbound rows "done", classifier ok (Haiku, ~$0.0003/msg)
## Staging data
- WARN staging was re-seeded at ~23:06 IST during this run (school renamed "Lodha World School", seed rows recreated); not done by the CTO seat. CodeMongerrr had not approved a reset.
## Student (web, riya@)
- PASS Home: week strip, 3 items incl. the assignment published minutes earlier, revision note shown
- PASS "I'm on it" -> card turns In progress
## Parent (web, sunita@)
- PASS Two children, Hindi translate switch, values translated, headings English, no console errors
- FAIL Riya shown as "all fine, nothing pending" while she has 3 open items incl. one needing revision
## Discord (web client, Hallpass Demo School)
- PASS server layout, per-grade categories, roles, bot online (gateway on)
- FAIL P0 /mywork in 7b-classroom stuck on "Hallpass is thinking..." (no answer after 16 s+)
- FAIL a plain question in 7b-classroom gets no reply; 7b-assignments forum empty after a web publish
## WhatsApp
- BLOCKED WHATSAPP_TOKEN / WHATSAPP_APP_SECRET not set on staging; needs CodeMongerrr's Meta token step
## Production (v0.2.0, same commit)
- PASS /api/health ok, /login 200
- NOT RUN registering a school on production (creates a real account; needs CodeMongerrr's yes). No bots on production by design.
## Production signup (approved by CodeMongerrr)
- PASS Register a school through the real screens: "Smoke Test School (fictional)", admin smoke-admin@hallpass.test (password in .env.production), first class 7-B, link code issued, admin overview and People load with empty states, no console errors
- FAIL launch: landing page shows the Cloudflare Turnstile TEST widget ("For testing only") - production needs a real site key (v0.5.0)
- FAIL launch: step 3 tells schools to add @hallpass_aibot, which is the staging bot, so a production school cannot link a class group yet (production bots are v0.5.0)
- GAP People on an empty class offers only "Invite a teacher"; no way to add or invite students yet (#69 / PR #100)

## Re-run after #104, #97, #105, #103 (staging c8ee7de, ~00:20 IST)
- PASS web publish (Mr. Khan, 8-A Science) -> Telegram topic in the 8-A group (outbox sent, topic 7, msg 8) and Discord #8a-assignments forum post (sent, visible), both within a minute
- PASS catch-up announced the earlier 7-B assignment to Discord #7b-assignments ("1 NEW")
- PASS parent page (Sunita, Hindi): Meera "3 things to do", Riya "teacher asked for 1 fix" (#103)
- PASS audience preview and picker (whole class / groups / chosen students) on the New assignment form
- FAIL audience preview says "2 in Telegram" when no student has a chat identity (counts web accounts) -> UI
- INFO no student DMs: no student on staging has a linked chat account; DMs need a student to /start the bot (or /as personas)
- NOT RUN Telegram app check of /mywork and buttons: needs full-screen control, which can only be approved at the Mac; 7-B group still needs /link HP7B42
