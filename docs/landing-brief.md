# Landing page brief

Paste the prompt below into Claude Design as one message. Attach `brand/index.html` (or a screenshot of it),
`brand/logo/` and two or three screens from the app so it has the real colours, type and product. Review the
hero first, then the rest section by section.

The page must look like a serious product made by a careful team: calm, precise and confident. It must not
look like a template, a toy or a crypto launch. Motion is used once, in the hero, to show how the product
works.

---

## Prompt

Design the marketing site home page for **Hallpass**, a school operations platform. Desktop 1440, tablet 768,
mobile 390.

### What Hallpass is

Schools already run on chat. Hallpass lives in the chat apps teachers, students and parents already use
(Telegram, Discord, and WhatsApp next), with a web app for staff. It reads assignment briefs and class rosters,
understands messages in English, Hindi and Hinglish, tracks every student's work, reminds the right people at
the right time, and keeps a full audit trail. The AI proposes; rules check every action; a teacher approves
anything important.

Readers: principals, coordinators and owners of private schools in India, deciding whether to book a demo.
Second reader: a teacher asking "will this make my week easier or harder?". Most will open it on a phone.

### Tone

Professional and quiet, like infrastructure you can trust with children's data. Think of a well-made
product page for a developer platform or a banking app, applied to schools. Specific, plain copy. No
gimmicks: no confetti, no bouncing icons, no 3D blobs, no gradient meshes, no cartoon mascots, no stock
photos of smiling students, no emoji.

### Brand (use exactly)

- Colour: school-bus yellow `#ffc41f` (accent fields and key highlights, not everything), ink `#151515`
  (text and dark sections), paper `#fffdf4` (light ground), red pen `#d8261b` only for the one thing that
  needs action. Neutrals lean warm.
- Type: Archivo 700/800 for headings, tight tracking; IBM Plex Sans for text; IBM Plex Mono for data, IDs and
  the pass slip. Four sizes on the page.
- Logo: the slip mark (an H on a ticket with a perforation). Use the supplied files.
- Signature object: the hall pass slip with fields (Actor, Scope, Approved by, Time, Trace) and an APPROVED
  stamp. Use it sparingly, in the hero and once more at most.

### Sections, in order

1. **Navigation.** Logo, Product, How it works, Integrations, Security, For schools, and a "Book a demo"
   button. Sticky, thin, white on scroll.

2. **Hero, with the motion graphic.** Left: the headline (draft: "Your school already runs on messages.
   Hallpass makes them work."), a one-line subhead, "Book a demo" and "See how it works". Under them, a quiet
   row of channel names (Telegram, Discord, WhatsApp, Web) as monochrome text badges, not brand logos.
   Right (stacked under the text on mobile): one looping motion graphic, 12 to 16 seconds, that shows the
   product working, end to end:
   1. A teacher's message arrives in a class chat: a PDF brief, "Fractions worksheet, due Thursday".
   2. It travels along one clean line into Hallpass and is read: three fields fill in (title, class 7-B, due
      Thu 09:00), each with a small confidence tick, and one missing field becomes a question.
   3. A policy check passes (a small shield line: "Teacher of 7-B · allowed").
   4. A hall pass slip slides in and gets stamped APPROVED by the teacher.
   5. The result fans out: the class board updates (a card moves from "Assigned" to "Published"), 28 students
      get the task in their chat, and a parent digest line appears in Hindi.
   6. A small audit line writes itself at the bottom with a trace ID, then the loop rests and restarts.
   Rules for the motion: vector shapes and type only, built from the brand palette; smooth easing, no bounce;
   one thing moves at a time; nothing flashes; text stays readable at every frame; it pauses when off screen
   and shows a single still frame (step 5) under `prefers-reduced-motion`. Deliver it as a frame-by-frame
   storyboard plus the timing table, so it can be built in SVG and CSS or Motion.

3. **Proof strip.** Four plain facts the product really does, in a row: "Reads PDFs, photos and voice notes",
   "English, Hindi, Kannada, Tamil", "Every action approved and logged", "Works in the apps you already use".
   No made-up customer numbers.

4. **How it works.** Five stations on one line: Message, Understood, Checked, Approved, Done. One sentence
   and one small example under each. Make clear that a person approves anything that matters.

5. **Product, by person.** A tabbed or four-column section:
   - Teachers: the 7:30 morning briefing, PDF to assignment in one tap, a live class board, feedback by voice.
   - Students: "my work" in chat, a "Stuck" button that tells the teacher, submit a photo of handwritten work.
   - Parents: a weekly digest in their language, escalations only when they matter, quiet mode.
   - Management: school pulse, overdue heat map, teacher tracker, cover desk, full audit trail.
   Each with one real-looking UI crop from the app (supplied screenshots), not illustrations.

6. **Teacher tracker.** A large, calm floor plan with teacher avatars in rooms, a time slider, and a cover
   card: "Ms. Iyer is out today. Mr. Khan is free in Lab 2, same subject. Approve cover?"

7. **Integrations.** A grid of cards: Telegram (class groups with topics per assignment), Discord (a full
   school server built in one command), WhatsApp (parents and 1:1, coming next), Web app, Cloudflare (runs at
   the edge, close to every school), OpenRouter (model routing with fallbacks). Text names and simple
   glyphs, not copied logos. Label WhatsApp "coming next".

8. **Specifications.** A clean two-column spec table, like a product data sheet:
   - Channels: Telegram, Discord, Web; WhatsApp next
   - Languages: English, Hindi, Hinglish input; digests in English, Hindi, Kannada, Tamil
   - Documents: PDF, DOCX, images, CSV rosters, voice notes
   - Roles: admin, coordinator, teacher, student, parent, each with scoped access
   - Approvals: high-impact actions wait for a teacher or admin
   - Reminders: quiet hours, escalation ladder, per-school policy
   - Audit: every action with actor, scope, outcome and trace ID
   - Reliability: messages stored before they are acknowledged, retried, never silently dropped
   - Data: every query scoped to one school, point-in-time restore, no student messages in third-party logs
   - Deployment: Cloudflare Workers, D1, R2, Queues

9. **Security and privacy.** Three short blocks with icons: "Parents only see their own child", "Students
   never see each other's work", "The AI can't act on its own". A link to a security page. No badges or
   certifications we don't have.

10. **FAQ.** Six questions: setup time, which apps, what the AI can and can't do, data and privacy, cost of
    messages, what happens when a model fails.

11. **Closing call to action.** A full-width yellow band: "See Hallpass run your school's week" with "Book a
    20-minute demo" and a short form (name, school, role, phone). Show the success state.

12. **Footer.** Ink background. Logo and one line; columns for Product (features, integrations, security,
    changelog), Company (about, contact), Legal (privacy, terms); contact email; "Made for schools in India";
    copyright line.

### Rules

- Real copy, written in full, plain and specific. No testimonials, customer logos, user counts or awards: we
  have none yet. Sample names are Ms. Rao, Ms. Iyer, Mr. Khan, Riya, Aarav.
- WCAG AA contrast, 44px targets, visible focus, headings in order, works at 360px.
- Generous white space, an 8px grid, one content width (1200px), aligned edges.

### Deliver

- Desktop, tablet and mobile frames for every section.
- The hero motion storyboard (6 frames) with a timing and easing table.
- Components to rebuild in React + Tailwind 4: nav, hero layout, channel badge, pass slip, stamp, station row,
  role tabs, UI crop frame, integration card, spec table, FAQ item, demo form with states, footer.
- Token sheet: colours, type scale, spacing, radius, shadow.

---

## After Claude Design

The UI seat rebuilds the approved design as the public home route in `apps/app/src`, in its own PR (v0.5.0).
The hero motion is SVG and CSS (or Motion), under 60 KB of script, paused off screen, with the reduced-motion
still frame. The demo form posts to `POST /api/demo-requests`. The OG images in `apps/app/public/og` are
updated to match.
