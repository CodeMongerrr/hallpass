// Public pages: a minimal home with "Book a demo" (the full landing page is being designed separately,
// see docs/landing-brief.md), sign in, school registration and invite redemption.
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { actions } from "../lib/store";
import { ApiProblem, DEMO, api, mockRequest, useMutation } from "../lib/api";
import { progress, signIn, whoAmI } from "../lib/remote";
import { TurnstileClosed, useTurnstile } from "../ui/Turnstile";
import { demoAccounts } from "../mocks/data";
import type { Me, Role } from "../mocks/types";
import { HOME, Logo, PERSONAS, PERSONA_PASSWORD } from "../ui/Shell";
import { Button, Card, CopyButton, Field, Input, ProblemNotice, Select, cx } from "../ui/kit";
import type { InvitePreview } from "../../worker/api/types";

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

const asProblem = (e: unknown, fallback: string) => (e instanceof ApiProblem ? e : new ApiProblem(fallback, 0, "internal"));

const ROLES = [["principal", "Principal"], ["coordinator", "Coordinator"], ["teacher", "Teacher"], ["it", "IT or office"], ["parent", "Parent"], ["other", "Something else"]] as const;

function BookDemo() {
  const [done, setDone] = useState(false);
  const ts = useTurnstile();
  const m = useMutation(async (idemKey: string, body: Record<string, string>) => {
    if (DEMO) await mockRequest(() => undefined);
    else await api("/api/demo-requests", { method: "POST", idemKey, body: { ...body, turnstileToken: ts.token } }).catch((e) => { ts.reset(); throw e; });
  });
  if (done) return (
    <div role="status" className="rounded-lg border-2 border-ink bg-white p-6 shadow-slip">
      <p className="font-display text-2xl font-black">Thanks. We'll call you within a school day.</p>
      <p className="mt-2 text-ink-2">The demo takes 20 minutes. We'll show it on your own classes if you send a timetable.</p>
    </div>
  );
  return (
    <form className="space-y-4 rounded-lg border-2 border-ink bg-white p-6 shadow-slip" onSubmit={async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
      if (await m.run(f)) setDone(true);
    }}>
      <h2 className="font-display text-2xl font-black">Book a 20-minute demo</h2>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Your name"><Input name="name" required maxLength={120} autoComplete="name" /></Field>
        <Field label="School"><Input name="school" required minLength={2} maxLength={160} autoComplete="organization" /></Field>
        <Field label="Your role"><Select name="role" defaultValue="principal">{ROLES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
        <Field label="Phone" hint="We call or WhatsApp, nothing else."><Input name="phone" type="tel" required pattern="^\+?[\d\s()-]{7,20}$" autoComplete="tel" placeholder="+91 98450 11223" /></Field>
      </div>
      <Field label="Email (optional)"><Input name="email" type="email" maxLength={200} autoComplete="email" /></Field>
      {ts.widget}
      {!ts.available && <TurnstileClosed />}
      {m.error && <ProblemNotice compact problem={m.error} />}
      <Button loading={m.pending} disabled={!ts.available || !ts.ready} className="w-full sm:w-auto">{m.pending ? "Sending…" : "Book a demo"}</Button>
    </form>
  );
}

export function Landing() {
  return (
    <PublicFrame yellow>
      <main className="mx-auto grid max-w-6xl items-start gap-10 px-4 pt-8 pb-16 sm:px-8 lg:grid-cols-[1fr_1fr] lg:pt-16">
        <div>
          <h1 className="text-5xl leading-[0.95] font-black sm:text-6xl">Nobody slips through the hallway.</h1>
          <p className="mt-6 max-w-xl text-lg">
            Hallpass is a school operations agent that lives in each class's Telegram group. It turns a forwarded brief into an assignment,
            tells a teacher exactly what a stuck student is stuck on, and sends parents a short note in their own language. A person approves anything that matters.
          </p>
          <p className="mt-6 flex flex-wrap gap-4 text-sm font-semibold">
            <Link to="/login" className="inline-flex min-h-11 items-center underline">Sign in</Link>
            <Link to="/join" className="inline-flex min-h-11 items-center underline">I have an invite code</Link>
            <Link to="/register" className="inline-flex min-h-11 items-center underline">Register a school</Link>
          </p>
        </div>
        <BookDemo />
      </main>
    </PublicFrame>
  );
}

function useEnter() {
  const nav = useNavigate();
  return (me: Me) => { actions.signIn(me); nav(HOME[me.role]); };
}

export function Login() {
  const enter = useEnter();
  // Already signed in (session cookie): skip the form.
  useEffect(() => { if (!DEMO) void whoAmI().then((me) => me && enter(me), () => undefined); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const m = useMutation(async (_k: string, email: string, password: string) => {
    if (DEMO) {
      // Demo mode: the email's prefix picks the seeded person.
      const role = (["admin", "teacher", "student", "guardian"] as Role[]).find((r) => email.startsWith(r));
      if (!role) throw new ApiProblem("In demo mode, use one of the people below.", 401, "unauthenticated");
      return enter({ ...demoAccounts[role], schoolId: "sch_greenfield", locale: "en" });
    }
    try { enter(await signIn(email, password)); }
    catch (e) { throw (e as ApiProblem).status === 401 ? new ApiProblem("That email and password don't match. Check them, or ask your school for a new invite.", 401, "unauthenticated") : e; }
  });
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    void m.run(String(f.get("email")).trim().toLowerCase(), String(f.get("password")));
  };
  const quick: [string, string, string][] = DEMO
    ? [["admin", "Coordinator", "Meena Joshi"], ["teacher", "Teacher", "Anjali Rao, Science"], ["student", "Student", "Aarav Sharma, 7-B"], ["guardian", "Parent", "Neha Sharma"]]
    : PERSONAS.map(([email, name, label]) => [email, name, label]);
  return (
    <PublicFrame>
      <div className="mx-auto max-w-md px-4 py-10">
        <h1 className="text-4xl font-black">Sign in</h1>
        <Card className="mt-6 p-5">
          <form className="space-y-4" onSubmit={submit}>
            <Field label="Email"><Input name="email" type="email" autoComplete="email" required /></Field>
            <Field label="Password"><Input name="password" type="password" autoComplete="current-password" required minLength={DEMO ? 0 : 8} /></Field>
            {m.error && <ProblemNotice compact problem={m.error} />}
            <Button className="w-full" loading={m.pending}>{m.pending ? "Signing in…" : "Sign in"}</Button>
          </form>
        </Card>
        {quick.length > 0 && (
          <section className="mt-8">
            <h2 className="font-mono text-xs uppercase tracking-[0.18em] text-ink-2">{DEMO ? "Demo school, sample data" : "Dev only: seeded people"}</h2>
            <div className="mt-3 grid grid-cols-2 gap-2">
              {quick.map(([key, label, who]) => {
                const busy = m.pending && m.pendingArgs?.[0] === key;
                return (
                  <button key={key} disabled={m.pending} aria-busy={busy || undefined} onClick={() => void m.run(key, DEMO ? "" : PERSONA_PASSWORD)} className={cx("rounded-md border-2 border-ink bg-white p-3 text-left shadow-slip-sm hover:bg-bus-soft disabled:opacity-50", busy && "animate-pulse")}>
                    <span className="block font-bold">{busy ? "Signing in…" : label}</span><span className="text-sm text-ink-2">{who}</span>
                  </button>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </PublicFrame>
  );
}

export function Register() {
  const enter = useEnter();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [me, setMe] = useState<Me | null>(null);
  const [joinCode, setJoinCode] = useState("");
  const ts = useTurnstile();
  const create = useMutation(async (idemKey: string, f: Record<string, string>) => {
    if (DEMO) { await mockRequest(() => undefined); setMe({ ...demoAccounts.admin, schoolId: "sch_greenfield", locale: "en" }); return; }
    await api("/api/register", { method: "POST", idemKey, body: { schoolName: f.schoolName, timezone: f.timezone, adminName: f.adminName, email: f.email, password: f.password, turnstileToken: ts.token } }).catch((e) => { ts.reset(); throw e; });
    setMe(await whoAmI()); // the response set the session cookie
  });
  const addClass = useMutation(async (idemKey: string, grade: string, name: string) => {
    if (DEMO) { await mockRequest(() => undefined); setJoinCode(`DEMO${name.replace(/\W/g, "")}`); return; }
    // A retry after the class step failed reuses the grade it already made.
    const p = progress.get(idemKey) ?? {};
    progress.set(idemKey, p);
    p.gradeId ??= (await api<{ id: string }>("/api/grades", { method: "POST", idemKey: `${idemKey}:grade`, body: { name: grade } })).id;
    const c = await api<{ joinCode: string | null }>("/api/classes", { method: "POST", idemKey, body: { gradeId: p.gradeId, name } });
    progress.delete(idemKey);
    setJoinCode(c.joinCode ?? "");
  });
  return (
    <PublicFrame>
      <div className="mx-auto max-w-xl px-4 py-10">
        <p className="font-mono text-xs uppercase tracking-[0.18em] text-ink-2">Step {step} of 3</p>
        <h1 className="text-4xl font-black">{["Register your school", "Your first class", "Add Hallpass to the class group"][step - 1]}</h1>
        <Card className="mt-6 p-5">
          {step === 1 && (
            <form className="space-y-4" onSubmit={async (e) => { e.preventDefault(); if (await create.run(Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>)) setStep(2); }}>
              <Field label="School name"><Input name="schoolName" required minLength={2} maxLength={120} placeholder="Greenfield Public School" /></Field>
              <Field label="Timezone" hint="Quiet hours and reminders follow this clock.">
                <Select name="timezone" defaultValue="Asia/Kolkata"><option>Asia/Kolkata</option><option>Asia/Dubai</option><option>Asia/Singapore</option><option>Europe/London</option></Select>
              </Field>
              <Field label="Your name"><Input name="adminName" required maxLength={120} autoComplete="name" /></Field>
              <Field label="Work email"><Input name="email" type="email" required autoComplete="email" /></Field>
              <Field label="Password" hint="At least 8 characters."><Input name="password" type="password" required minLength={8} autoComplete="new-password" /></Field>
              {ts.widget}
              {!ts.available && <TurnstileClosed />}
              {create.error && <ProblemNotice compact problem={create.error} />}
              <Button className="w-full" loading={create.pending} disabled={!ts.available || !ts.ready}>{create.pending ? "Creating…" : "Create school"}</Button>
            </form>
          )}
          {step === 2 && (
            <form className="space-y-4" onSubmit={async (e) => { e.preventDefault(); const f = new FormData(e.currentTarget); if (await addClass.run(String(f.get("grade")), String(f.get("name")))) setStep(3); }}>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Grade"><Input name="grade" required defaultValue="Grade 7" maxLength={60} /></Field>
                <Field label="Class name"><Input name="name" required defaultValue="7-B" maxLength={30} /></Field>
              </div>
              {addClass.error && <ProblemNotice compact problem={addClass.error} />}
              <Button className="w-full" loading={addClass.pending}>{addClass.pending ? "Creating…" : "Create class"}</Button>
            </form>
          )}
          {step === 3 && (
            <div className="space-y-4">
              <ol className="list-decimal space-y-2 pl-5">
                <li>In Telegram, open the class group and add <strong>@{BOT}</strong>.</li>
                <li>Make it an admin (it removes misplaced submissions and opens a topic per assignment).</li>
                <li>Send this in the group:</li>
              </ol>
              <div className="flex items-center justify-between gap-2 rounded-md border-2 border-ink bg-bus-soft p-3">
                <code className="font-mono text-lg font-semibold">/link {joinCode || "(code)"}</code>
                <CopyButton text={`/link ${joinCode}`} className="px-3 py-1 text-sm" />
              </div>
              <Button className="w-full" disabled={!me} onClick={() => me && enter(me)}>Go to the school pulse</Button>
            </div>
          )}
        </Card>
      </div>
    </PublicFrame>
  );
}

/** Redeem on the web. Its own component so the bot check mounts with the form. */
function RedeemForm({ clean }: { clean: string }) {
  const enter = useEnter();
  const ts = useTurnstile();
  const m = useMutation(async (idemKey: string, f: Record<string, string>) => {
    if (DEMO) { const role = ({ S: "student", G: "guardian", T: "teacher" } as Record<string, Role>)[clean[0]!] ?? "student"; return enter({ ...demoAccounts[role], schoolId: "sch_greenfield", locale: "en" }); }
    await api("/api/redeem", { method: "POST", idemKey, body: { code: clean, name: f.name, email: f.email, password: f.password, turnstileToken: ts.token } }).catch((e) => { ts.reset(); throw e; });
    const me = await whoAmI();
    if (me) enter(me);
  });
  return (
          <Card className="mt-4 p-5">
            <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void m.run(Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>); }}>
              <h2 className="font-display text-xl font-black">Make your web account</h2>
              <Field label="Your name"><Input name="name" required maxLength={120} autoComplete="name" /></Field>
              <Field label="Email"><Input name="email" type="email" required autoComplete="email" /></Field>
              <Field label="Password" hint="At least 8 characters."><Input name="password" type="password" required minLength={8} autoComplete="new-password" /></Field>
              {ts.widget}
              {!ts.available && <TurnstileClosed />}
              {m.error && <ProblemNotice compact problem={m.error} />}
              <Button className="w-full" loading={m.pending} disabled={!ts.available || !ts.ready}>{m.pending ? "Joining…" : "Join"}</Button>
            </form>
          </Card>
  );
}

export function Join() {
  const [params] = useSearchParams();
  const [code, setCode] = useState(params.get("code") ?? "");
  const [web, setWeb] = useState(false);
  const [whatsappLink, setWhatsappLink] = useState<string | null>(null);
  const clean = code.trim().toUpperCase();
  const valid = clean.length >= 6 && clean.length <= 16;
  useEffect(() => {
    setWhatsappLink(null);
    if (DEMO || !valid) return;
    let live = true;
    api<InvitePreview>(`/api/invites/preview?code=${encodeURIComponent(clean)}`)
      .then((p) => { if (live && p.valid) setWhatsappLink(p.whatsappLink ?? null); }, () => {});
    return () => { live = false; };
  }, [clean, valid]);
  return (
    <PublicFrame>
      <div className="mx-auto max-w-md px-4 py-10">
        <h1 className="text-4xl font-black">Join with a code</h1>
        <p className="mt-2 text-ink-2">Your school or teacher sent you a code. It works once and expires after 3 days.</p>
        <Card className="mt-6 p-5">
          <Field label="Invite code"><Input value={code} onChange={(e) => setCode(e.target.value)} autoCapitalize="characters" spellCheck={false} className="font-mono text-lg tracking-widest uppercase" aria-invalid={!!code && !valid} /></Field>
          {code && !valid && <p role="alert" className="mt-2 text-sm text-pen">That code looks too short or too long. Copy it exactly from the message your school sent.</p>}
          <div className="mt-4 grid gap-2">
            <a aria-disabled={!valid} className={cx("inline-flex min-h-11 items-center justify-center rounded-md border-2 border-ink bg-ink px-4 py-2 font-semibold text-paper", !valid && "pointer-events-none opacity-50")} href={`https://t.me/${BOT}?start=${encodeURIComponent(clean)}`} target="_blank" rel="noreferrer">Open in Telegram</a>
            {whatsappLink && <a className="inline-flex min-h-11 items-center justify-center rounded-md border-2 border-ink bg-white px-4 py-2 font-semibold text-ink hover:bg-bus-soft" href={whatsappLink} target="_blank" rel="noreferrer">Open in WhatsApp</a>}
            <Button tone="ghost" disabled={!valid} onClick={() => setWeb(true)}>Use the website instead</Button>
          </div>
          <p className="mt-3 text-sm text-ink-2">Most families use Telegram or WhatsApp: reminders and weekly updates come there.</p>
        </Card>
        {web && valid && <RedeemForm clean={clean} />}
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
        <Link to="/" className="mt-6 inline-flex min-h-11 items-center underline">Back to the start</Link>
      </div>
    </PublicFrame>
  );
}
