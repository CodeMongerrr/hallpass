import { useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { actions } from "../lib/store";
import { demoAccounts } from "../mocks/data";
import type { Role } from "../mocks/types";
import { HOME, Logo } from "../ui/Shell";
import { Button, Card, Field, Input, LinkButton, Select, cx } from "../ui/kit";

const BOT = "hallpass_aibot";

function PublicFrame({ children, yellow }: { children: ReactNode; yellow?: boolean }) {
  return (
    <div className={cx("min-h-dvh", yellow ? "bg-bus" : "bg-paper")}>
      <header className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-4 sm:px-8">
        <Link to="/" className="tight"><Logo /></Link>
        <nav aria-label="Account" className="flex items-center gap-2 text-sm font-semibold sm:gap-4">
          <Link to="/join" className="inline-flex items-center px-2 underline-offset-4 hover:underline">I have a code</Link>
          <Link to="/login" className="inline-flex items-center px-2 underline-offset-4 hover:underline">Sign in</Link>
        </nav>
      </header>
      {children}
    </div>
  );
}

function Bubble({ from, children, me }: { from: string; children: ReactNode; me?: boolean }) {
  return (
    <div className={cx("max-w-[85%] rounded-lg border-2 border-ink px-3 py-2 text-sm", me ? "ml-auto bg-white" : "bg-bus-soft")}>
      <p className="font-mono text-[10px] uppercase tracking-wider text-ink-2">{from}</p>
      {children}
    </div>
  );
}

export function Landing() {
  return (
    <PublicFrame yellow>
      <section className="mx-auto grid max-w-6xl gap-10 px-4 pt-6 pb-16 sm:px-8 lg:grid-cols-[1.15fr_1fr] lg:pt-12">
        <div>
          <p className="font-mono text-xs uppercase tracking-[0.2em]">School operations, in the class group you already use</p>
          <h1 className="mt-3 text-5xl leading-[0.95] font-black sm:text-7xl">Nobody slips<br />through the<br /><span className="bg-ink px-2 text-bus">hallway.</span></h1>
          <p className="mt-6 max-w-xl text-lg">
            Hallpass sits in each class's Telegram group. It turns a forwarded brief into an assignment, tells a stuck student's teacher what they are stuck on,
            and sends parents a plain-language note in their own language. A person approves anything that matters.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <LinkButton to="/register" tone="ink">Register your school</LinkButton>
            <LinkButton to="/join" tone="ghost">I have an invite code</LinkButton>
          </div>
        </div>
        <Card className="relative rotate-1 p-4 sm:p-5" as="div">
          <p className="mb-3 flex items-center justify-between font-mono text-xs uppercase tracking-wider"><span>Hallpass 7-B · Fractions 4B</span><span className="text-ink-2">Telegram</span></p>
          <div className="space-y-2">
            <Bubble from="Diya" me>stuck on Q9, how do you add 2/3 and 3/4</Bubble>
            <Bubble from="Hallpass">Is it finding the common bottom number, or adding once you have it?</Bubble>
            <Bubble from="Diya" me>the common bottom number</Bubble>
            <Bubble from="Hallpass">Got it. I've told Ms. Reddy exactly that. You won't get reminders while she looks at it.</Bubble>
          </div>
          <div className="mt-4 rounded-md border-2 border-dashed border-pen bg-pen-soft p-3 text-sm">
            <p className="font-semibold text-pen">To Ms. Reddy</p>
            Diya is stuck on Q9: finding a common denominator. 3 others in 7-B are stuck on the same question.
          </div>
        </Card>
      </section>
      <section className="border-t-2 border-ink bg-paper">
        <div className="mx-auto grid max-w-6xl gap-4 px-4 py-14 sm:grid-cols-2 sm:px-8 lg:grid-cols-4">
          {[
            ["Teachers", "Forward a PDF, check the fields it read against the quotes it read them from, answer its questions, approve. A live board shows who is stuck."],
            ["Students", "One list of what is due this week across subjects. Hand in by photo, PDF, voice note or text. Say you're stuck and the nagging stops."],
            ["Parents", "Only your own children. A short weekly note in English, Hindi, Kannada, Tamil, Marathi or Bengali, at a time you pick. Quiet mode for exams."],
            ["Coordinators", "Where work is piling up, which teacher is where right now, who can cover a sick colleague, and why the agent did each thing it did."],
          ].map(([h, b]) => (
            <Card key={h} className="p-5" as="article">
              <h2 className="text-xl font-extrabold">{h}</h2>
              <p className="mt-2 text-ink-2">{b}</p>
            </Card>
          ))}
        </div>
        <div className="mx-auto max-w-6xl px-4 pb-16 sm:px-8">
          <h2 className="text-2xl font-black">How it decides</h2>
          <ol className="mt-4 grid gap-3 sm:grid-cols-3">
            {[["The model proposes", "It reads the message or document and suggests an action with the exact quote it relied on."], ["Plain code authorizes", "Role and class checks run outside the model. A parent asking about someone else's child is refused."], ["A person approves", "Anything high-impact waits for one tap. Every step is logged under one trace id you can open."]].map(([h, b], i) => (
              <li key={h} className="flex gap-3 rounded-lg border-2 border-ink bg-white p-4">
                <span className="font-display text-3xl font-black text-pen">{i + 1}</span>
                <span><strong className="block">{h}</strong><span className="text-ink-2">{b}</span></span>
              </li>
            ))}
          </ol>
        </div>
      </section>
    </PublicFrame>
  );
}

function enter(role: Role, nav: ReturnType<typeof useNavigate>) {
  const a = demoAccounts[role];
  actions.signIn({ ...a, schoolId: "sch_greenfield", locale: "en" });
  nav(HOME[role]);
}

export function Login() {
  const nav = useNavigate();
  const [err, setErr] = useState("");
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const email = String(new FormData(e.currentTarget).get("email")).toLowerCase();
    // shortcut: mock sign-in by email prefix until Better Auth routes exist.
    const role = (["admin", "teacher", "student", "guardian"] as Role[]).find((r) => email.startsWith(r));
    if (role) enter(role, nav); else setErr("We couldn't sign you in with that email and password. Try a demo account below.");
  };
  return (
    <PublicFrame>
      <div className="mx-auto max-w-md px-4 py-10">
        <h1 className="text-4xl font-black">Sign in</h1>
        <Card className="mt-6 p-5">
          <form className="space-y-4" onSubmit={submit} noValidate>
            <Field label="Email"><Input name="email" type="email" autoComplete="email" required /></Field>
            <Field label="Password"><Input name="password" type="password" autoComplete="current-password" required /></Field>
            {err && <p role="alert" className="rounded border-2 border-pen bg-pen-soft p-2 text-sm text-pen">{err}</p>}
            <Button className="w-full">Sign in</Button>
          </form>
        </Card>
        <section className="mt-8">
          <h2 className="font-mono text-xs uppercase tracking-[0.18em] text-ink-2">Demo school: Greenfield Public School</h2>
          <div className="mt-3 grid grid-cols-2 gap-2">
            {([["admin", "Coordinator", "Meena Joshi"], ["teacher", "Teacher", "Anjali Rao, Science"], ["student", "Student", "Aarav Sharma, 7-B"], ["guardian", "Parent", "Neha Sharma"]] as const).map(([r, label, who]) => (
              <button key={r} onClick={() => enter(r, nav)} className="rounded-md border-2 border-ink bg-white p-3 text-left shadow-slip-sm hover:bg-bus-soft">
                <span className="block font-bold">{label}</span><span className="text-sm text-ink-2">{who}</span>
              </button>
            ))}
          </div>
        </section>
      </div>
    </PublicFrame>
  );
}

export function Register() {
  const nav = useNavigate();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [school, setSchool] = useState("");
  const [cls, setCls] = useState("7-B");
  const code = `${(school || "SCH").replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase()}-${cls.replace(/[^A-Za-z0-9]/g, "")}-${String(Math.floor(Math.random() * 90) + 10)}`;
  return (
    <PublicFrame>
      <div className="mx-auto max-w-xl px-4 py-10">
        <p className="font-mono text-xs uppercase tracking-[0.18em] text-ink-2">Step {step} of 3</p>
        <h1 className="text-4xl font-black">{["Register your school", "Your first class", "Add Hallpass to the class group"][step - 1]}</h1>
        <Card className="mt-6 p-5">
          {step === 1 && (
            <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); setStep(2); }}>
              <Field label="School name"><Input required value={school} onChange={(e) => setSchool(e.target.value)} placeholder="Greenfield Public School" /></Field>
              <Field label="Timezone" hint="Quiet hours and reminders follow this clock.">
                <Select defaultValue="Asia/Kolkata"><option>Asia/Kolkata</option><option>Asia/Dubai</option><option>Asia/Singapore</option><option>Europe/London</option></Select>
              </Field>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Your name"><Input required autoComplete="name" /></Field>
                <Field label="Your role"><Select><option>Coordinator</option><option>Principal</option><option>Office admin</option></Select></Field>
              </div>
              <Field label="Work email"><Input type="email" required autoComplete="email" /></Field>
              <Field label="Password" hint="At least 10 characters."><Input type="password" required minLength={10} autoComplete="new-password" /></Field>
              <p className="text-sm text-ink-2">A quick bot check runs before we create the school.</p>
              <Button className="w-full">Create school</Button>
            </form>
          )}
          {step === 2 && (
            <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); setStep(3); }}>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Grade"><Input required defaultValue="Grade 7" /></Field>
                <Field label="Class name"><Input required value={cls} onChange={(e) => setCls(e.target.value)} /></Field>
              </div>
              <p className="text-sm text-ink-2">You can import the full roster from a spreadsheet next; we'll show you any duplicate rows before anything is saved.</p>
              <Button className="w-full">Create class</Button>
            </form>
          )}
          {step === 3 && (
            <div className="space-y-4">
              <ol className="list-decimal space-y-2 pl-5">
                <li>In Telegram, open the class group and add <strong>@{BOT}</strong>.</li>
                <li>Make it an admin (it needs to delete misplaced submissions and create a topic per assignment).</li>
                <li>Send this in the group:</li>
              </ol>
              <div className="flex items-center justify-between gap-2 rounded-md border-2 border-ink bg-bus-soft p-3">
                <code className="font-mono text-lg font-semibold">/link {code}</code>
                <Button tone="ghost" className="tight px-3 py-1 text-sm" onClick={() => navigator.clipboard?.writeText(`/link ${code}`)}>Copy</Button>
              </div>
              <Button className="w-full" onClick={() => enter("admin", nav)}>Go to the school pulse</Button>
            </div>
          )}
        </Card>
      </div>
    </PublicFrame>
  );
}

const ROLE_OF: Record<string, Role> = { S: "student", G: "guardian", T: "teacher" };
export function Join() {
  const nav = useNavigate();
  const [params] = useSearchParams();
  const [code, setCode] = useState(params.get("code") ?? "");
  const [checked, setChecked] = useState<null | { role: Role; who: string }>(null);
  const [err, setErr] = useState("");
  const check = (e: FormEvent) => {
    e.preventDefault();
    const c = code.trim().toUpperCase();
    // shortcut: format check only; Backend verifies the hashed code, expiry and single use.
    if (!/^[SGT]-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(c)) { setChecked(null); setErr("That code doesn't look right. It's three parts, like G-7K2P-Q9XD, on the note your school sent."); return; }
    setErr("");
    const role = ROLE_OF[c[0]!]!;
    setChecked({ role, who: role === "guardian" ? "Parent of Aarav Sharma (7-B)" : role === "student" ? "Aarav Sharma, 7-B" : "Teacher at Greenfield Public School" });
  };
  return (
    <PublicFrame>
      <div className="mx-auto max-w-md px-4 py-10">
        <h1 className="text-4xl font-black">Join with a code</h1>
        <p className="mt-2 text-ink-2">Your school or teacher sent you a code. It works once and expires after 3 days.</p>
        <Card className="mt-6 p-5">
          <form className="space-y-4" onSubmit={check}>
            <Field label="Invite code"><Input value={code} onChange={(e) => setCode(e.target.value)} placeholder="G-7K2P-Q9XD" autoCapitalize="characters" spellCheck={false} className="font-mono text-lg tracking-widest uppercase" aria-invalid={!!err} /></Field>
            {err && <p role="alert" className="text-sm text-pen">{err}</p>}
            <Button className="w-full">Check code</Button>
          </form>
        </Card>
        {checked && (
          <Card className="mt-4 bg-bus-soft p-5">
            <p className="font-mono text-xs uppercase tracking-wider text-ink-2">This code is for</p>
            <p className="text-xl font-extrabold">{checked.who}</p>
            <p className="mt-3 text-sm">Most families use Telegram: reminders and the weekly note come there. You can also use this website.</p>
            <div className="mt-4 grid gap-2">
              <a className="inline-flex items-center justify-center rounded-md border-2 border-ink bg-ink px-4 py-2 font-semibold text-paper" href={`https://t.me/${BOT}?start=${encodeURIComponent(code.trim().toUpperCase())}`} target="_blank" rel="noreferrer">Open in Telegram</a>
              <Button tone="ghost" onClick={() => enter(checked.role, nav)}>Continue on the web</Button>
            </div>
          </Card>
        )}
      </div>
    </PublicFrame>
  );
}

export function NotFound() {
  return (
    <PublicFrame>
      <div className="mx-auto max-w-md px-4 py-16 text-center">
        <p className="font-display text-7xl font-black text-pen">404</p>
        <h1 className="mt-2 text-2xl font-black">This hallway goes nowhere</h1>
        <LinkButton to="/" className="mt-6">Back to the start</LinkButton>
      </div>
    </PublicFrame>
  );
}
