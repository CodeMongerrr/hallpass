# Landing page brief for Claude Design

Paste the prompt below into Claude Design as one message. Attach `docs/hallpass-blueprint.html` (or its
screenshot) so it has the colour and type references. Ask for revisions section by section after the first pass.

---

## Prompt

Design a marketing landing page for **Hallpass**, a school operations agent.

**What it is.** Hallpass runs a school's everyday coordination from the chat apps people already use (Telegram,
WhatsApp, Discord), with a web app for staff. Teachers forward a PDF brief and get a ready assignment to approve.
Students say "stuck on Q3" and the teacher knows within a minute. Parents get a short weekly digest in their own
language. Coordinators see where every teacher is on a live campus map and can arrange cover for an absent teacher
in two taps. The AI proposes; people approve; every action is logged.

**Who reads it.** School principals, coordinators and owners of private schools in India, mostly on phones,
deciding whether to book a demo. Second reader: teachers who will ask "is this more work for me?".

**The idea to build the page around: a hall pass.** The slip a student carries that says who may be where, and
who signed it. Every Hallpass action carries one. Use that as the visual language: a printed pass slip with
fields (Actor, Scope, Approved by, Time) and a rubber stamp, school-bus yellow, ink black, and red-pen marks for
what needs attention. Paper texture lightly; no skeuomorphic clutter.

**Visual direction**
- Colour: school-bus yellow `#ffc41f` as large flat fields, ink `#151515`, red pen `#d8261b` for the one thing
  that needs action, white paper `#fffdf4`. Dark sections are ink with yellow type.
- Type: Archivo 800 for headings (tight tracking), IBM Plex Sans for body, Plex Mono only in the pass slips.
- Illustration: flat geometric, one light direction. No stock photos, no 3D blobs, no purple gradients, no emoji.
- Motion: one moment only: the APPROVED stamp landing on a pass as the hero loads. Respect reduced motion.

**Sections, in order**
1. Nav: wordmark, How it works, For teachers, For parents, Security, Book a demo (button).
2. Hero: headline that states the outcome (draft: "Your school runs on messages. Hallpass runs the messages."),
   one-line subhead, Book a demo + See it work. Picture: a chat thread where a teacher forwards a PDF, Hallpass
   replies with the parsed assignment and Approve / Edit buttons, and a pass slip stamped APPROVED beside it.
3. Three channels strip: Telegram for class groups, WhatsApp for parents, Discord for the whole school. Show
   generic chat bubbles with each channel's name as text; do not copy the apps' interfaces or logos.
4. How it works: four stations on one line: Message -> Understood -> Checked -> Approved -> Done, each with a
   tiny example. Make clear a human approves anything important.
5. For each person, four columns or tabs: Teachers (briefing at 7:30, PDF to assignment, live class board),
   Students (my work, stuck button, submit a photo), Parents (weekly digest in Hindi/Kannada/Tamil, quiet mode),
   Management (school pulse, audit trail, cost meter).
6. Teacher tracker: a large illustrated floor plan with teacher avatars in rooms, a time slider, and a cover
   desk card ("Ms. Iyer is out. Mr. Khan is free in Lab 2, same subject. Approve?").
7. Trust: privacy and safety in plain words: parents only see their own child; students never see others'
   work; every action is logged; the AI cannot act without permission; data stays in our database with daily
   restore points. Use icons and short lines, no badges or certifications we don't have.
8. Closing call to action on a full yellow band: "Book a 20-minute demo" with a simple form (name, school,
   role, phone) that shows a success state.
9. Footer: wordmark, short line, links, contact email placeholder.

**Content rules.** Write all copy in full, plain and warm, no buzzwords. No testimonials, customer logos,
statistics or awards: we have none yet. Use believable sample names (Ms. Rao, Riya, Aarav) and mark the page
as a concept where it shows data.

**Deliver**
- Desktop (1440) and mobile (390) for every section, plus a 768 check of the hero.
- Components I can rebuild in React + Tailwind 4: pass slip, stamp, chat bubble with buttons, station row,
  role tabs, floor-plan card, demo form with states.
- A small token sheet: colours, type scale (4 sizes), spacing, radius.
- Accessible: WCAG AA contrast, 44px targets, visible focus, real headings in order.

---

## After Claude Design

The UI engineer rebuilds the approved design as a route in `apps/app/src` (public, no login), using the
tokens above, with the demo form posting to `/api/demo-requests`.
