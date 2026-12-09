// Public home (docs/landing-brief.md): hero with the product loop, how it works, by person, channels,
// spec sheet, security, FAQ and the demo form. Motion is CSS only (landing.css), paused off screen.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { Logo } from "../ui/Shell";
import { cx } from "../ui/kit";
import { BookDemo } from "./public";
import "./landing.css";

const NAV = [["#how", "How it works"], ["#people", "Product"], ["#channels", "Channels"], ["#security", "Security"], ["#faq", "FAQ"]] as const;

function useScrolled() {
  const [s, set] = useState(false);
  useEffect(() => {
    const on = () => set(window.scrollY > 8);
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);
  return s;
}

// Sections below the fold ease in once. Anything already on screen, or any browser without the observer, stays visible.
function useReveal() {
  useEffect(() => {
    if (!("IntersectionObserver" in window)) return;
    const els = [...document.querySelectorAll<HTMLElement>(".hp-reveal")].filter((el) => el.getBoundingClientRect().top > window.innerHeight);
    const io = new IntersectionObserver((entries) => entries.forEach((e) => {
      if (e.isIntersecting) { e.target.removeAttribute("data-hidden"); io.unobserve(e.target); }
    }), { rootMargin: "0px 0px -10% 0px" });
    els.forEach((el) => { el.dataset.hidden = "true"; io.observe(el); });
    return () => io.disconnect();
  }, []);
}

function Nav() {
  const scrolled = useScrolled();
  return (
    <header className={cx("sticky top-0 z-30 transition-colors", scrolled ? "border-b border-rule bg-paper/95 backdrop-blur" : "bg-bus")}>
      <div className="mx-auto flex h-16 max-w-[1200px] items-center justify-between gap-4 px-4 sm:px-8">
        <Link to="/" aria-label="Hallpass home"><Logo /></Link>
        <nav aria-label="Sections" className="hidden items-center gap-6 text-sm font-semibold lg:flex">
          {NAV.map(([href, label]) => <a key={href} href={href} className="underline-offset-4 hover:underline">{label}</a>)}
        </nav>
        <div className="flex items-center gap-2 text-sm font-semibold">
          <Link to="/login" className="inline-flex min-h-11 items-center px-3 underline-offset-4 hover:underline">Sign in</Link>
          <a href="#demo" className="inline-flex min-h-11 items-center rounded-md border-2 border-ink bg-ink px-4 text-paper shadow-slip-sm hover:bg-ink/85">Book a demo</a>
        </div>
      </div>
    </header>
  );
}

const Tick = () => <span aria-hidden className="inline-grid size-4 place-items-center rounded-full bg-go text-[10px] leading-none font-bold text-white">✓</span>;

/** The product loop: a brief arrives in chat, is read, checked, approved, sent out and logged. */
function HeroLoop() {
  const ref = useRef<HTMLDivElement>(null);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (!ref.current || !("IntersectionObserver" in window)) return;
    const io = new IntersectionObserver(([e]) => setPaused(!e?.isIntersecting));
    io.observe(ref.current);
    return () => io.disconnect();
  }, []);
  return (
    <div ref={ref} className={cx("hp-run relative", paused && "hp-paused")} role="img"
      aria-label="How Hallpass works: Ms. Rao posts a fractions worksheet in the 7-B chat. Hallpass reads the title, class and due date, checks she teaches 7-B, she approves it, 28 students and their parents are told, and the action is logged with a trace ID.">
      <div aria-hidden className="relative rounded-[14px] border-2 border-ink bg-surface p-4 shadow-slip-lg sm:p-5">
        <div className="flex items-center justify-between border-b border-rule pb-3 font-mono text-xs text-ink-2">
          <span>7-B · Maths · Thursday</span>
          <span className="inline-flex items-center gap-1.5"><span className="size-2 rounded-full bg-go" /> live</span>
        </div>

        <div className="relative mt-4 space-y-3 pl-6">
          <span data-line className="absolute top-2 bottom-2 left-[7px] w-0.5 bg-ink/15" />

          {/* 1. The message arrives */}
          <div data-step="1" className="relative">
            <Dot />
            <p className="font-mono text-[11px] tracking-wide text-ink-2 uppercase">Telegram · 7-B class group</p>
            <div className="mt-1 inline-flex max-w-full items-center gap-3 rounded-lg rounded-tl-sm border border-rule bg-sky-soft px-3 py-2">
              <span className="grid h-9 w-7 shrink-0 place-items-center rounded-sm border border-ink/30 bg-white font-mono text-[9px] font-bold text-pen">PDF</span>
              <span className="min-w-0 text-sm"><b>Ms. Rao:</b> Fractions worksheet, due Thursday</span>
            </div>
          </div>

          {/* 2. Read: three fields fill */}
          <div data-step="2" className="relative">
            <Dot />
            <p className="font-mono text-[11px] tracking-wide text-ink-2 uppercase">Read by Hallpass</p>
            <dl className="mt-1 grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1.5 rounded-lg border border-rule bg-paper px-3 py-2 text-sm">
              <dt data-step="3" className="text-ink-2">Title</dt><dd data-step="3" className="font-semibold">Fractions worksheet</dd><span data-step="3"><Tick /></span>
              <dt data-step="4" className="text-ink-2">Class</dt><dd data-step="4" className="font-semibold">7-B, 28 students</dd><span data-step="4"><Tick /></span>
              <dt data-step="5" className="text-ink-2">Due</dt><dd data-step="5" className="font-semibold">Thu 09:00 <span className="font-normal text-ink-2">(asked Ms. Rao)</span></dd><span data-step="5"><Tick /></span>
            </dl>
          </div>

          {/* 3. Policy check */}
          <div data-step="6" className="relative">
            <Dot />
            <p className="inline-flex items-center gap-2 rounded-md border border-go/30 bg-go-soft px-2.5 py-1 text-sm font-semibold text-go">
              <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2.2"><path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z" /><path d="m8.5 12 2.5 2.5 4.5-5" /></svg>
              Teacher of 7-B · allowed
            </p>
          </div>

          {/* 4. The pass slip, stamped */}
          <div data-step="7" className="relative">
            <Dot />
            <div className="relative overflow-hidden rounded-lg border-2 border-ink bg-bus-soft px-3 py-2.5 font-mono text-xs">
              <div className="grid grid-cols-[6.5rem_1fr] gap-y-1">
                <span className="text-ink-2">ACTOR</span><span>Hallpass</span>
                <span className="text-ink-2">SCOPE</span><span>assignment.publish · 7-B</span>
                <span className="text-ink-2">APPROVED BY</span><span>Ms. Rao</span>
              </div>
              {/* The stamp sits in its own row under the perforation, so it never covers a field at any width. */}
              <div className="mt-2 flex items-center justify-between gap-3 border-t-2 border-dashed border-ink/40 pt-2">
                <span className="text-ink-2">08:14 · Thu</span>
                <span data-step="8" className="rounded-sm border-[3px] border-pen px-2 py-0.5 font-display text-base font-black tracking-wider text-pen">APPROVED</span>
              </div>
            </div>
          </div>

          {/* 5. Fan-out */}
          <div className="relative grid gap-2 sm:grid-cols-3">
            <Dot />
            <FanOut step="9" label="Students" value="28 got it in chat" />
            <FanOut step="10" label="Class board" value="Published" />
            <FanOut step="11" label="Parents · हिन्दी" value="गुरुवार तक जमा करें" />
          </div>

          {/* 6. Audit line */}
          <p data-step="12" className="relative font-mono text-[11px] text-ink-2">
            <Dot />
            08:14:22 · trace 7f3a-c21e · assignment.publish · ok
          </p>
        </div>
      </div>
    </div>
  );
}

const Dot = () => <span aria-hidden className="absolute top-1.5 -left-6 size-[16px] rounded-full border-2 border-ink bg-bus" />;

function FanOut({ step, label, value }: { step: string; label: string; value: string }) {
  return (
    <div data-step={step} className="rounded-lg border border-rule bg-white px-3 py-2">
      <p className="font-mono text-[10px] tracking-wide text-ink-2 uppercase">{label}</p>
      <p className="text-sm font-semibold">{value}</p>
    </div>
  );
}

function Hero() {
  return (
    <section className="hp-grid relative overflow-hidden border-b-2 border-ink bg-bus">
      <div className="mx-auto grid max-w-[1200px] items-center gap-12 px-4 pt-10 pb-16 sm:px-8 lg:grid-cols-[1.05fr_1fr] lg:pt-16 lg:pb-24">
        <div>
          <p className="inline-flex items-center gap-2 rounded-full border-2 border-ink bg-paper px-3 py-1 font-mono text-xs font-medium">
            <span className="size-2 rounded-full bg-go" /> School operations, in the chat you already use
          </p>
          <h1 className="mt-6 text-5xl leading-[0.95] font-black tracking-[-0.03em] text-balance sm:text-6xl xl:text-7xl">
            Your school already runs on messages. Hallpass makes them work.
          </h1>
          <p className="mt-6 max-w-xl text-lg text-ink/85">
            A brief becomes an assignment, a stuck student reaches the teacher, and parents hear in their own language. The AI proposes; a person approves anything that matters.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <a href="#demo" className="inline-flex min-h-12 items-center rounded-md border-2 border-ink bg-ink px-6 font-semibold text-paper shadow-slip hover:-translate-y-px hover:shadow-slip-lg">Book a demo</a>
            <a href="#how" className="inline-flex min-h-12 items-center rounded-md border-2 border-ink bg-paper px-6 font-semibold shadow-slip hover:-translate-y-px hover:shadow-slip-lg">See how it works</a>
          </div>
          <ul aria-label="Works in" className="mt-10 flex flex-wrap items-center gap-2 font-mono text-xs">
            <li className="mr-1 text-ink/70">Works in</li>
            {["Telegram", "WhatsApp", "Discord", "Web"].map((c) => <li key={c} className="rounded border border-ink/40 bg-paper/70 px-2 py-1">{c}</li>)}
          </ul>
        </div>
        <HeroLoop />
      </div>
    </section>
  );
}

function Section({ id, eyebrow, title, intro, children, tone = "paper" }: { id?: string; eyebrow: string; title: string; intro?: string; children: ReactNode; tone?: "paper" | "white" | "ink" }) {
  return (
    <section id={id} className={cx("scroll-mt-20 border-b-2 border-ink", tone === "ink" ? "bg-ink text-paper" : tone === "white" ? "bg-surface" : "bg-paper")}>
      <div className="hp-reveal mx-auto max-w-[1200px] px-4 py-20 sm:px-8 lg:py-28">
        <p className={cx("font-mono text-xs font-medium tracking-[0.18em] uppercase", tone === "ink" ? "text-bus" : "text-ink-2")}>{eyebrow}</p>
        <h2 className="mt-3 max-w-3xl text-4xl leading-[1.05] font-black tracking-[-0.02em] text-balance sm:text-5xl">{title}</h2>
        {intro && <p className={cx("mt-5 max-w-2xl text-lg", tone === "ink" ? "text-paper/75" : "text-ink-2")}>{intro}</p>}
        <div className="mt-12">{children}</div>
      </div>
    </section>
  );
}

const PROOF = ["Reads PDFs, photos and voice notes", "Digests in English, Hindi, Kannada, Tamil", "Every action approved and logged", "Works in the apps you already use"];

function Proof() {
  return (
    <div className="border-b-2 border-ink bg-ink text-paper">
      <ul className="mx-auto grid max-w-[1200px] grid-cols-2 gap-px bg-paper/15 lg:grid-cols-4">
        {PROOF.map((p, i) => (
          <li key={p} className="flex items-center gap-3 bg-ink px-4 py-6 sm:px-8">
            <span className="font-mono text-xs text-bus">0{i + 1}</span>
            <span className="text-sm font-semibold sm:text-base">{p}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const STATIONS: [string, string, string][] = [
  ["Message", "A teacher forwards a brief, a student asks a question, a parent replies.", "“Fractions worksheet, due Thursday”"],
  ["Understood", "Hallpass reads it and fills the fields. A missing field becomes a question, never a guess.", "Title · Class 7-B · Due: asked"],
  ["Checked", "Rules check who is asking and what they may touch, every time, on the server.", "Teacher of 7-B · allowed"],
  ["Approved", "Anything that matters waits for a person: publishing work, messaging parents.", "Approved by Ms. Rao"],
  ["Done", "Students get it in chat, the board updates, and the action is logged.", "trace 7f3a-c21e · ok"],
];

function HowItWorks() {
  return (
    <Section id="how" eyebrow="How it works" title="Five stations, and a person at the one that matters." intro="Every message takes the same path. The model only proposes; fixed rules and a teacher decide.">
      <ol className="grid gap-4 md:grid-cols-5">
        {STATIONS.map(([name, text, ex], i) => (
          <li key={name} className={cx("relative flex flex-col rounded-lg border-2 border-ink p-5", name === "Approved" ? "bg-bus shadow-slip" : "bg-surface")}>
            <span className="font-mono text-xs text-ink-2">{String(i + 1).padStart(2, "0")}</span>
            <h3 className="mt-2 text-xl font-extrabold">{name}</h3>
            <p className="mt-2 grow text-sm text-ink/80">{text}</p>
            <p className="mt-4 border-t border-dashed border-ink/30 pt-3 font-mono text-xs">{ex}</p>
          </li>
        ))}
      </ol>
    </Section>
  );
}

const PEOPLE: [string, string, string[]][] = [
  ["Teachers", "Less chasing, more teaching.", ["A 7:30 briefing with what changed today", "A PDF or photo becomes an assignment in one approval", "A live board of who's done, stuck or silent", "Feedback typed or spoken, delivered to the student's chat"]],
  ["Students", "Help without the hand-raise.", ["“My work” in chat, due dates in order", "Say you're stuck; your teacher sees exactly where", "Hand in a photo, a file or a voice note", "A receipt with the attempt number, every time"]],
  ["Parents", "Calm, in their own language.", ["A weekly digest in English, Hindi, Kannada or Tamil", "Messages only when something needs them", "One child at a time, with consent per child", "Quiet hours respected"]],
  ["Management", "The whole school at a glance.", ["Overdue work by class and subject", "Cover desk for absent teachers", "Morning briefing for coordinators", "A full audit trail with trace IDs"]],
];

function People() {
  const [tab, setTab] = useState(0);
  return (
    <Section id="people" tone="white" eyebrow="Product" title="One system. Four people, each with their own view.">
      <div role="tablist" aria-label="Who it's for" className="flex flex-wrap gap-2">
        {PEOPLE.map(([who], i) => (
          <button key={who} role="tab" id={`tab-${i}`} aria-selected={tab === i} aria-controls={`panel-${i}`} onClick={() => setTab(i)}
            className={cx("min-h-11 rounded-full border-2 border-ink px-5 font-semibold transition-colors", tab === i ? "bg-ink text-paper" : "bg-paper hover:bg-bus-soft")}>{who}</button>
        ))}
      </div>
      {PEOPLE.map(([who, line, points], i) => (
        <div key={who} role="tabpanel" id={`panel-${i}`} aria-labelledby={`tab-${i}`} hidden={tab !== i} className="mt-8 grid gap-8 lg:grid-cols-[1fr_1.2fr]">
          <div>
            <h3 className="text-3xl font-black">{line}</h3>
            <p className="mt-3 text-ink-2">{who === "Parents" ? "Families stay informed without another app to install." : who === "Students" ? "Everything happens in the chat they already check." : who === "Teachers" ? "Hallpass does the follow-up; you decide what goes out." : "See what's slipping before it becomes a problem."}</p>
          </div>
          <ul className="grid gap-3 sm:grid-cols-2">
            {points.map((p) => <li key={p} className="flex gap-3 rounded-lg border-2 border-ink bg-paper p-4 text-sm font-medium"><span aria-hidden className="mt-1 size-2.5 shrink-0 rounded-full bg-bus ring-2 ring-ink" />{p}</li>)}
          </ul>
        </div>
      ))}
    </Section>
  );
}

const CHANNELS: [string, string, string][] = [
  ["Telegram", "Class groups with a topic per assignment, and a private chat for every student.", "Live"],
  ["WhatsApp", "Parents and one-to-one student chats, with templates after the 24-hour window.", "Live"],
  ["Discord", "A full school server, set up with one command: grades, classes and roles.", "Live"],
  ["Web app", "For staff: boards, approvals, rosters, cover and the audit trail.", "Live"],
];

function Channels() {
  return (
    <Section id="channels" eyebrow="Channels" title="No new app for students or parents." intro="Hallpass meets each person where they already are. Staff get a web app for the work that needs a bigger screen.">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {CHANNELS.map(([name, text, status]) => (
          <div key={name} className="group rounded-lg border-2 border-ink bg-surface p-5 shadow-slip transition-transform hover:-translate-y-1">
            <div className="flex items-center justify-between">
              <h3 className="text-xl font-extrabold">{name}</h3>
              <span className="rounded-full bg-go-soft px-2 py-0.5 font-mono text-[11px] text-go">{status}</span>
            </div>
            <p className="mt-3 text-sm text-ink/80">{text}</p>
          </div>
        ))}
      </div>
    </Section>
  );
}

const SPECS: [string, string][] = [
  ["Channels", "Telegram, WhatsApp, Discord, Web"],
  ["Languages", "English, Hindi and Hinglish input; digests in English, Hindi, Kannada, Tamil"],
  ["Documents", "PDF, Word, images, CSV and Excel rosters, voice notes"],
  ["Roles", "Admin, coordinator, teacher, student, parent, each with scoped access"],
  ["Approvals", "High-impact actions wait for a teacher or admin"],
  ["Reminders", "Quiet hours, an escalation ladder, policy per school"],
  ["Audit", "Every action with actor, scope, outcome and trace ID"],
  ["Reliability", "Messages stored before they are acknowledged, retried, never silently dropped"],
  ["Data", "Every query scoped to one school; point-in-time restore"],
  ["Runs on", "Cloudflare Workers, D1, R2 and Queues, close to every school"],
];

function Specs() {
  return (
    <Section eyebrow="Specifications" tone="white" title="The data sheet.">
      <dl className="grid border-t-2 border-ink md:grid-cols-2 md:gap-x-12">
        {SPECS.map(([k, v]) => (
          <div key={k} className="grid grid-cols-[8.5rem_1fr] gap-4 border-b border-rule py-4">
            <dt className="font-mono text-xs font-medium tracking-wide text-ink-2 uppercase">{k}</dt>
            <dd className="text-sm">{v}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

const SECURITY: [string, string][] = [
  ["Parents only see their own child", "Every request is checked against the family link on the server, not hidden in the page."],
  ["Students never see each other's work", "Hand-ins, feedback and marks are scoped to the student and their teachers."],
  ["The AI can't act on its own", "It proposes. Rules check it, and a person approves anything that reaches students or families."],
];

function Security() {
  return (
    <Section id="security" tone="ink" eyebrow="Security and privacy" title="Built for children's data from the first line.">
      <div className="grid gap-4 md:grid-cols-3">
        {SECURITY.map(([t, d]) => (
          <div key={t} className="rounded-lg border-2 border-paper/25 p-6">
            <svg viewBox="0 0 24 24" className="size-7 text-bus" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z" /></svg>
            <h3 className="mt-4 text-xl font-extrabold">{t}</h3>
            <p className="mt-2 text-sm text-paper/75">{d}</p>
          </div>
        ))}
      </div>
    </Section>
  );
}

const FAQ: [string, string][] = [
  ["How long does setup take?", "An afternoon. Register the school, import the roster from your spreadsheet, and link each class group with its join code."],
  ["Which apps does it work in?", "Telegram, WhatsApp and Discord for students and families, and a web app for staff."],
  ["What can the AI do, and what can't it?", "It reads documents and messages, fills in fields and drafts replies. It can't publish work or message families without a person's approval."],
  ["Where is our data kept?", "In a database scoped per school, with point-in-time restore. Logs leave out student and family personal data."],
  ["What does messaging cost?", "Chat replies cost a fraction of a rupee each, and every school has a daily spending cap."],
  ["What happens when the AI fails?", "The message is kept, the sender is told plainly, and it's retried or shown to staff. Nothing is silently dropped."],
];

function Faq() {
  return (
    <Section id="faq" eyebrow="FAQ" title="Questions schools ask first.">
      <div className="divide-y-2 divide-ink border-y-2 border-ink">
        {FAQ.map(([q, a]) => (
          <details key={q} className="group py-2">
            <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 text-lg font-bold [&::-webkit-details-marker]:hidden">
              {q}
              <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-full border-2 border-ink transition-transform group-open:rotate-45">+</span>
            </summary>
            <p className="max-w-3xl pb-4 text-ink-2">{a}</p>
          </details>
        ))}
      </div>
    </Section>
  );
}

function Cta() {
  return (
    <section id="demo" className="hp-grid scroll-mt-20 border-b-2 border-ink bg-bus">
      <div className="hp-reveal mx-auto grid max-w-[1200px] items-start gap-10 px-4 py-20 sm:px-8 lg:grid-cols-[1fr_1.1fr] lg:py-28">
        <div>
          <h2 className="text-4xl leading-[1.02] font-black tracking-[-0.02em] text-balance sm:text-6xl">See Hallpass run your school's week.</h2>
          <p className="mt-5 max-w-md text-lg">Twenty minutes, on your own classes if you send a timetable. We'll call or WhatsApp, nothing else.</p>
          <p className="mt-8 flex flex-wrap gap-4 text-sm font-semibold">
            <Link to="/register" className="inline-flex min-h-11 items-center underline">Register a school</Link>
            <Link to="/join" className="inline-flex min-h-11 items-center underline">I have an invite code</Link>
          </p>
        </div>
        <BookDemo />
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="bg-ink text-paper">
      <div className="mx-auto grid max-w-[1200px] gap-10 px-4 py-14 sm:px-8 md:grid-cols-[1.5fr_1fr_1fr]">
        <div>
          <span className="rounded-md bg-bus px-2 py-1 text-ink"><Logo /></span>
          <p className="mt-5 max-w-sm text-sm text-paper/70">School operations in the chat apps teachers, students and parents already use. Made for schools in India.</p>
        </div>
        <nav aria-label="Product" className="text-sm">
          <h3 className="font-mono text-xs tracking-[0.18em] text-bus uppercase">Product</h3>
          <ul className="mt-4 space-y-2">{NAV.map(([href, label]) => <li key={href}><a href={href} className="text-paper/80 hover:text-paper hover:underline">{label}</a></li>)}</ul>
        </nav>
        <nav aria-label="Account" className="text-sm">
          <h3 className="font-mono text-xs tracking-[0.18em] text-bus uppercase">Get started</h3>
          <ul className="mt-4 space-y-2">
            <li><Link to="/login" className="text-paper/80 hover:text-paper hover:underline">Sign in</Link></li>
            <li><Link to="/register" className="text-paper/80 hover:text-paper hover:underline">Register a school</Link></li>
            <li><Link to="/join" className="text-paper/80 hover:text-paper hover:underline">I have a code</Link></li>
          </ul>
        </nav>
      </div>
      <p className="mx-auto max-w-[1200px] border-t border-paper/15 px-4 py-6 font-mono text-xs text-paper/50 sm:px-8">© {new Date().getFullYear()} Hallpass</p>
    </footer>
  );
}

export function Landing() {
  useReveal();
  return (
    <div className="min-h-dvh bg-paper">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded focus:bg-ink focus:px-3 focus:py-2 focus:text-paper">Skip to content</a>
      <Nav />
      <main id="main">
        <Hero />
        <Proof />
        <HowItWorks />
        <People />
        <Channels />
        <Specs />
        <Security />
        <Faq />
        <Cta />
      </main>
      <Footer />
    </div>
  );
}
