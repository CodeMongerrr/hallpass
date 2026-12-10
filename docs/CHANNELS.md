# Channels: Telegram, WhatsApp, Discord

All three sit behind the same `ChannelAdapter` and `Envelope`. Nothing past the gateway knows which app a
message came from. Each channel gets the job it is best at, instead of forcing one shape on all three.

| | Telegram | WhatsApp | Discord |
|---|---|---|---|
| Best for | Class groups, students | Parents, 1:1 nudges, approvals on the go | Whole-school space: classes, staff room, threads |
| Groups | Supergroups with Topics, any size | Groups API: max 8 people, Official Business Account only, join by invite link | Servers with categories, channels, forums, threads, roles |
| Private data goes | DM | 1:1 chat | Ephemeral replies and DMs |
| Bot setup | BotFather token (done) | Meta app, WhatsApp test number, permanent token | Developer Portal app, bot token, server invite |
| Min age (ToS) | 13+ (16+ in parts of the EU) | 13+ (16+ in parts of the EU) | 13+ |

Students under 13 use the web app; their parents use any channel.

## WhatsApp

**Facts that shape the design.** Meta's Groups API caps groups at 8 participants, only for Official Business
Accounts (verified, approved by Meta), and people join through an invite link the business approves. Free-form
replies are allowed only within 24 hours of the person's last message; outside that, only approved templates.
A test number can message at most 5 verified recipient phones.

**So WhatsApp is the personal channel, not the class channel.**
- Parents: opt-in, weekly digest, escalations with "Seen" button, quiet mode, their language.
- Students: `/mywork`-style menus as reply buttons and list messages, submit photo/PDF/voice, "I'm stuck".
- Teachers: approve a parsed brief, a cover plan or a revision with buttons, without opening the web app.
- Small groups, once we have an Official Business Account: "help circles" of up to 7 blocked students plus a
  teacher, created by the bot from the blocked list, closed when the assignment closes.
- Utility templates to register: `link_code`, `assignment_reminder`, `parent_digest`, `escalation_notice`,
  `cover_assigned`, `submission_receipt`.

**Testing with several accounts.** Test mode: 1:1 with up to 5 verified numbers (one teacher, two students, two
parents). Groups cannot be tested until the business is verified and approved as an Official Business Account,
which takes Meta's review and is not guaranteed.

### Configure the test number

The Worker already handles WhatsApp messages at `/webhooks/whatsapp`. Keep the test credentials out of Git and
configure these four values as Worker secrets for the environment that will receive the demo:

| Secret | Meta value |
|---|---|
| `WHATSAPP_TOKEN` | A system-user access token with WhatsApp messaging access |
| `WHATSAPP_PHONE_NUMBER_ID` | The test number's phone number ID, not its visible phone number |
| `WHATSAPP_APP_SECRET` | The Meta app secret used to verify signed webhook requests |
| `WHATSAPP_VERIFY_TOKEN` | A random string you choose and also enter in the webhook settings |

For local development, put them in `apps/app/.dev.vars`. For a deployed environment, run
`pnpm exec wrangler secret put <NAME> --env <staging|production>` from `apps/app` once for each secret. Do not
copy `.env` or `.dev.vars` into a deployment; those files can contain local-only settings.

In the Meta app's WhatsApp webhook configuration, set the callback URL to
`https://<worker-host>/webhooks/whatsapp`, enter the same verify token, and subscribe to the `messages` field.
The GET handshake checks that token; inbound POSTs are verified with the app secret before they are stored.
Use the matching Worker environment: staging at `https://hallpass-staging.joshionchain.workers.dev` or
production at `https://hallpass-production.joshionchain.workers.dev`.

Add each demo phone in the Meta test-number setup as a verified recipient. Start the chat from that phone with
`JOIN <invite-code>` so the account links to the intended Hallpass student or parent. Test replies, buttons,
and delivery status while the 24-hour customer-service window is open. Outside that window, Hallpass sends only
an approved template; it does not fall back to an unsolicited free-form message. Keep the demo on one-to-one
chats: the test number is not a class-group channel.

**The template after 24 hours.** Approve one utility template in Meta with a single body parameter (for example
"Hallpass update: {{1}}") and set its name as `WHATSAPP_TEMPLATE` (and `WHATSAPP_TEMPLATE_LANG` if not `en`).
Any message past the window then goes out in it. The text becomes one line (new lines turn into " · ") and the
buttons are dropped. Without it, such a message fails with `outside_24h_window` and shows in Operations.

## One person, several accounts

A person can be linked on Telegram, WhatsApp and Discord at once. Their private messages (reminders, new work,
doubt replies, lesson check-ins, briefings) go to one account: the one they chose, else Telegram, then WhatsApp,
then Discord (`personal()` in `channels/persona.ts`). `/channels`, in any of the three, lists their accounts.
From there they can choose one, or unlink the account they're writing from (after a confirmation that says where
messages go next). Unlinking removes only that link: past messages, work and records stay. Linking again needs a
new invite. Settings → Channels shows the school's view of the same three channels.

## Discord

### Shape: one server per school, built by the bot from Hallpass data

The admin clicks **Connect Discord** in the web app, picks or creates a server, and adds the bot through
Discord's OAuth invite. `/hallpass setup` then builds everything from the school's classes. Re-running it is
safe: it creates what is missing and never deletes messages.

```
WELCOME
  #start-here          everyone: how to link, rules. Only channel Unverified can see
  #announcements       read-only, school-wide
GRADE 7
  #7b-announcements    read-only for students and parents; bot and 7-B teachers post
  #7b-classroom        7-B students + teachers chat; bot reads for "stuck", progress
  #7b-assignments      forum: one post per assignment, tags due-this-week / blocked / done
  7B study room        voice
GRADE 8
  ...same per class
PARENTS
  #parents-7b          7-B parents read-only: digests, events. Personal details only by DM
STAFF                  teachers, coordinators, admin only
  #staff-room          chat
  #approvals           parsed briefs, roster imports, policy changes, each with Approve / Edit / Reject
  #cover-desk          absences and suggested cover, Approve buttons
  #where-is            one live message the bot edits: who is in which room, from the tracker
ADMIN
  #hallpass-log        audit feed: denials, failures, model errors. Admin only
```

### Roles and how they display

| Role | Colour | Shown separately in member list | Sees |
|---|---|---|---|
| Admin | ink | yes | everything |
| Coordinator | red | yes | everything except #hallpass-log settings |
| Teacher | yellow | yes | STAFF, WELCOME, their classes' channels |
| Teacher · 7-B | none (permission role) | no | 7-B channels |
| Student · 7-B | none | no | 7-B channels, WELCOME |
| Parent · 7-B | grey | yes, under "Parents" | #parents-7b, WELCOME, DMs from the bot |
| Unverified | none | no | #start-here only |
| Hallpass (bot) | yellow | yes | what it needs to post and manage threads |

- Nicknames are set by the bot from Hallpass: teachers "Ms. Rao · Maths", students "Riya S.", parents
  "Riya's parent". No surnames or phone numbers on display.
- **Hallpass owns roles.** A sync job reapplies roles from Hallpass data. A role added by hand in Discord is
  reverted and logged, so a mistake in Discord can never widen access.

### Linking accounts
1. A new member lands in #start-here as Unverified.
2. They press **Link my Hallpass account**: an ephemeral message with a button to the web app, which uses
   Discord OAuth (`identify` only) to tie their Discord id to their Hallpass record. Invite codes work too:
   `/link K7Q2PX`.
3. The bot assigns roles and nickname; the right categories appear. Nothing private is ever posted in a channel.

### How people use it
- Students: `/mywork`, `/stuck`, `/submit` with an attachment. Replies are ephemeral (only they see them).
  Questions about an assignment go in its forum post.
- Teachers: `/assign` opens a modal; a PDF dropped in #approvals is parsed and comes back as a card with
  Approve / Edit / Reject; feedback via a modal from the submission card; `/here Lab 2`; `/cover`.
- Parents: digest by DM in their language, "Seen" button on escalations, `/quiet`.
- Admin: `/hallpass setup`, `/hallpass sync`, audit feed in #hallpass-log.

### How it runs on Cloudflare
- Slash commands, buttons and modals come in as **HTTP interactions** to `/webhooks/discord`, verified with
  Ed25519. They fit the Worker exactly like Telegram webhooks.
- Reading normal chat messages (for "stuck on Q3") needs the Discord **Gateway** WebSocket. One Durable Object
  holds that connection, heartbeats with alarms, and turns messages into Envelopes. This needs the privileged
  Message Content intent; we can start without it by using slash commands only.
- Intents: Guilds, Guild Members (privileged, for join detection and role sync), Message Content (privileged,
  optional).

## What CodeMongerrr provides

**Discord**
- An OK to create the bot app in the Discord Developer Portal from your logged-in Chrome (it creates a bot
  token, so it needs your yes), or create it yourself and put `DISCORD_APP_ID`, `DISCORD_PUBLIC_KEY`,
  `DISCORD_BOT_TOKEN` in `.env`.
- A test server (the bot can build it once added).
- Two or three extra Discord accounts for student / parent testing (account creation is yours to do).

**WhatsApp**
- A Meta developer account and a Meta Business portfolio, logged in.
- An OK to create the Meta app and add WhatsApp (gives a free test number), or create it yourself.
- Up to 5 phone numbers that will act as testers; each owner confirms a code Meta sends them.
- For groups and real use later: a phone number not already on WhatsApp, business verification documents, and
  an Official Business Account application.
