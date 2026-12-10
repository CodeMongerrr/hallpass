import { useEffect, useState, type ReactNode } from "react";
import { NavLink, Navigate, Outlet, ScrollRestoration, useLocation, useNavigate } from "react-router";
import { StaffSearch } from "./Search";
import { actions, useStore } from "../lib/store";
import { DEMO } from "../lib/api";
import { signIn } from "../lib/remote";
import { useLive } from "../lib/live";
import { demoAccounts } from "../mocks/data";
import type { Role } from "../mocks/types";
import { ProblemNotice, Skeleton, Tag, cx } from "./kit";

export const HOME: Record<Role, string> = { admin: "/admin", coordinator: "/coordinator", teacher: "/teacher", student: "/student", guardian: "/guardian" };

// Three to five places per role (docs/plans/school-ops-expansion.md, section 3). New features go inside them as
// tabs and drawers, never as another item here.
type Item = [to: string, label: string, icon: keyof typeof ICONS];
export const NAV: Record<Role, Item[]> = {
  admin: [["/admin", "Overview", "home"], ["/admin/people", "People", "people"], ["/admin/academics", "Academics", "book"], ["/admin/operations", "Operations", "pulse"], ["/admin/settings", "Settings", "gear"]],
  coordinator: [["/coordinator", "Overview", "home"], ["/coordinator/teachers", "Teachers", "people"], ["/coordinator/classes", "Classes", "grid"]],
  teacher: [["/teacher", "Overview", "home"], ["/teacher/classes", "Classes", "grid"], ["/teacher/work", "Academic work", "book"], ["/teacher/inbox", "Inbox", "inbox"]],
  student: [["/student", "Home", "home"], ["/student/learning", "My learning", "book"], ["/student/doubts", "Doubts", "ask"]],
  guardian: [["/guardian", "Home", "home"], ["/guardian/children", "Children", "people"], ["/guardian/updates", "Updates", "bell"]],
};

// One stroke icon set, 24 grid, drawn here so the bottom bar and sidebar match.
const ICONS = {
  home: "M4 11 12 4l8 7v9h-5v-6H9v6H4z",
  people: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm-6 9c0-3.3 2.7-6 6-6s6 2.7 6 6M16 4.5a3.5 3.5 0 0 1 0 6.5M18 14c2 .8 3 2.7 3 6",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  book: "M4 5c3-1.5 5.5-1.5 8 0v15c-2.5-1.5-5-1.5-8 0zM12 5c2.5-1.5 5-1.5 8 0v15c-3-1.5-5.5-1.5-8 0",
  inbox: "M3 13l3-8h12l3 8v6H3zM3 13h5l1.5 2.5h5L16 13h5",
  pulse: "M3 12h4l2.5-6 4 12 2.5-6H21",
  gear: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM19 12l2-1-2-3.5-2.2.6a7 7 0 0 0-1.6-.9L14.5 5h-5l-.7 2.2a7 7 0 0 0-1.6.9L5 7.5 3 11l2 1v0L3 13l2 3.5 2.2-.6c.5.4 1 .7 1.6.9l.7 2.2h5l.7-2.2c.6-.2 1.1-.5 1.6-.9l2.2.6L21 13z",
  ask: "M4 5h16v11H9l-5 4zM10 9a2 2 0 1 1 2.8 1.8c-.5.3-.8.7-.8 1.2M12 14.2v.3",
  bell: "M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 20a2 2 0 0 0 4 0",
} as const;
function Icon({ name, className }: { name: keyof typeof ICONS; className?: string }) {
  return <svg viewBox="0 0 24 24" className={cx("size-6 shrink-0", className)} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" aria-hidden><path d={ICONS[name]} /></svg>;
}

/** Renders a page only for the roles that may see it; anyone else lands on their own home. */
export function Allow({ roles, children }: { roles: Role[]; children: ReactNode }) {
  const me = useStore().me;
  if (me && !roles.includes(me.role)) return <Navigate to={HOME[me.role]} replace />;
  return <>{children}</>;
}

export function Logo({ className }: { className?: string }) {
  return (
    <span className={cx("inline-flex items-center gap-2 font-display text-xl font-black tracking-tight", className)}>
      {/* The slip mark, brand/logo/mark.svg. */}
      <svg viewBox="0 0 64 64" className="size-8" aria-hidden>
        <path fill="var(--hp-on-yellow)" d="M17 4H47A5 5 0 0 1 52 9V42A4 4 0 0 0 52 50V55A5 5 0 0 1 47 60H17A5 5 0 0 1 12 55V50A4 4 0 0 0 12 42V9A5 5 0 0 1 17 4Z" />
        <path fill="var(--hp-yellow)" d="M20 12h8v10h8V12h8v26h-8V29h-8v9h-8z" />
        <path stroke="var(--hp-yellow)" strokeWidth="2.5" strokeDasharray="4 3.333" d="M19 46H45" />
      </svg>
      Hallpass
    </span>
  );
}

function LiveDot() {
  const live = useStore().liveStatus;
  const label = { open: "Live", connecting: "Connecting", closed: "Reconnecting…", mock: "Demo data" }[live];
  // Quiet on purpose: a dropped socket is routine; the data refetches when it comes back.
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink-2" role="status" aria-live="polite">
      <span className={cx("size-2.5 rounded-full border border-ink", live === "open" ? "bg-go" : live === "mock" ? "bg-bus" : "bg-white")} />
      {label}
    </span>
  );
}

// Seeded web logins (apps/app/seed.sql, ENVIRONMENT=dev only). Compiled out of production builds.
// shortcut: signs in as the seed account; swap for Backend's web /as endpoint when it lands.
export const PERSONAS = import.meta.env.DEV ? [
  ["admin@hallpass.test", "Anita Menon", "admin"], ["coord@hallpass.test", "Priya Nair", "coordinator"],
  ["rao@hallpass.test", "Ms. Rao", "teacher, 7-B"], ["das@hallpass.test", "Mr. Das", "teacher, 8-A"],
  ["riya@hallpass.test", "Riya Sharma", "student"], ["aarav@hallpass.test", "Aarav Shah", "student"],
  ["meera@hallpass.test", "Meera Iyer", "student"], ["sunita@hallpass.test", "Sunita Sharma", "Riya's parent"],
] as const : [];
export const PERSONA_PASSWORD = import.meta.env.DEV ? "hallpass-demo" : "";

/** Dev only: who you are testing as, and a switch to any seeded persona. */
function TestingAs() {
  const me = useStore().me, nav = useNavigate();
  const [switching, setSwitching] = useState(false);
  if (!import.meta.env.DEV || DEMO || !me) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 bg-ink px-4 py-1.5 text-sm text-paper sm:px-8" role="region" aria-label="Testing">
      <span><span className="font-mono text-xs uppercase tracking-wider text-bus">Testing as</span> <strong>{me.name}</strong> · {me.role}{switching && " · switching…"}</span>
      <label className="ml-auto inline-flex items-center gap-2">
        <span className="sr-only">Switch persona</span>
        <select disabled={switching} aria-busy={switching || undefined} className="tight rounded border border-paper/40 bg-ink px-2 py-1 text-sm disabled:opacity-50" value={me.email ?? ""}
          onChange={async (e) => {
            setSwitching(true);
            try {
              const next = await signIn(e.target.value, PERSONA_PASSWORD).catch(() => null);
              if (!next) return;
              actions.signIn(next);
              nav(HOME[next.role]);
            } finally { setSwitching(false); }
          }}>
          {!PERSONAS.some(([email]) => email === me.email) && <option value="">{me.name}</option>}
          {PERSONAS.map(([email, name, label]) => <option key={email} value={email}>{name} ({label})</option>)}
        </select>
      </label>
    </div>
  );
}

/** Demo mode: hop between the four seeded people. */
function RoleSwitch() {
  const me = useStore().me, nav = useNavigate();
  return (
    <label className="inline-flex items-center gap-2 text-xs">
      <span className="font-mono uppercase tracking-wider text-ink-2">View as</span>
      <select
        className="tight rounded border-2 border-ink bg-white px-2 py-1 text-sm font-semibold"
        value={me?.role}
        onChange={(e) => {
          const a = demoAccounts[e.target.value as keyof typeof demoAccounts];
          actions.signIn({ ...a, schoolId: "sch_greenfield", locale: "en" });
          nav(HOME[a.role]);
        }}
      >
        <option value="admin">Admin</option><option value="coordinator">Coordinator</option><option value="teacher">Teacher</option><option value="student">Student</option><option value="guardian">Guardian</option>
      </select>
    </label>
  );
}

/** The one layout for every signed-in page; each route checks its own roles with <Allow>. */
export function Shell() {
  const s = useStore(), me = s.me, loc = useLocation();
  const [signingOut, setSigningOut] = useState(false);
  const doSignOut = async () => { if (signingOut) return; setSigningOut(true); try { await actions.signOut(); } finally { setSigningOut(false); } };
  useLive(me?.schoolId);
  useEffect(() => { void actions.boot(); }, []);
  useEffect(() => { if (me?.userId) void actions.load(); }, [me?.userId]);
  if (me === undefined) return s.sync.status === "error" && s.sync.error ? <div className="p-8"><ProblemNotice problem={s.sync.error} onRetry={() => location.reload()} /></div> : <div className="p-8"><Skeleton /></div>;
  // Signed out: come back to this exact page after signing in (a link from chat, a bookmark).
  if (!me) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  const nav = NAV[me.role];
  const link = ({ isActive }: { isActive: boolean }) => cx("flex items-center gap-3 rounded-md px-3 py-2 font-semibold whitespace-nowrap", isActive ? "bg-ink text-bus" : "hover:bg-ink/10");
  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[232px_1fr]">
      <ScrollRestoration />
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:bg-bus focus:p-2">Skip to content</a>
      <aside className="border-b-2 border-ink bg-bus lg:sticky lg:top-0 lg:h-dvh lg:border-r-2 lg:border-b-0">
        <div className="flex items-center justify-between gap-3 px-4 py-3 lg:block lg:px-5 lg:py-6">
          <NavLink to={HOME[me.role]} className="tight"><Logo /></NavLink>
          <p className="hidden text-sm font-medium lg:mt-1 lg:block">{s.school.name}</p>
          <div className="lg:hidden"><LiveDot /></div>
        </div>
        <nav aria-label="Main" className="hidden px-3 lg:block">
          <ul className="flex flex-col gap-1">
            {nav.map(([to, label, icon]) => <li key={to}><NavLink end={to === HOME[me.role]} to={to} className={link}><Icon name={icon} className="size-5" />{label}</NavLink></li>)}
          </ul>
        </nav>
        <div className="hidden px-5 py-4 lg:absolute lg:bottom-0 lg:block lg:w-full">
          <p className="text-sm font-semibold">{me.name}</p>
          <button className="min-h-11 text-sm underline disabled:opacity-50" disabled={signingOut} aria-busy={signingOut || undefined} onClick={() => void doSignOut()}>{signingOut ? "Signing out…" : "Sign out"}</button>
        </div>
      </aside>
      <div className="min-w-0 pb-[calc(4.5rem+env(safe-area-inset-bottom))] lg:pb-0">
        <TestingAs />
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule bg-paper/90 px-4 py-2 backdrop-blur sm:px-8">
          <div className="hidden lg:block"><LiveDot /></div>
          {s.school.agentPaused && <p className="rounded bg-pen px-2 py-0.5 text-xs font-bold text-white">Agent paused: nothing is sent until a coordinator resumes it</p>}
          <div className="ml-auto flex items-center gap-3">
            {(me.role === "admin" || me.role === "teacher" || me.role === "coordinator") && <StaffSearch />}
            {DEMO ? <><Tag tone="bus">demo data</Tag><RoleSwitch /></> : null}
            <button className="min-h-11 text-sm underline disabled:opacity-50 lg:hidden" disabled={signingOut} aria-busy={signingOut || undefined} onClick={() => void doSignOut()}>{signingOut ? "Signing out…" : "Sign out"}</button>
          </div>
        </div>
        <main id="main" className="mx-auto max-w-7xl px-4 py-6 sm:px-8 sm:py-8">
          {s.sync.at === null
            ? s.sync.status === "error" ? <ProblemNotice problem={s.sync.error!} onRetry={() => void actions.load()} /> : <Skeleton />
            : <>
                {s.sync.status === "error" && (
                  <div className="mb-4"><ProblemNotice compact problem={{ ...s.sync.error!, title: `Couldn't refresh. Showing data from ${new Date(s.sync.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. ${s.sync.error!.title}` }} onRetry={() => void actions.load()} /></div>
                )}
                <Outlet />
              </>}
        </main>
      </div>
      {/* Phones: the same places as a bottom tab bar, within thumb reach. */}
      <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-40 border-t-2 border-ink bg-bus pb-[env(safe-area-inset-bottom)] lg:hidden">
        <ul className="grid" style={{ gridTemplateColumns: `repeat(${nav.length}, minmax(0, 1fr))` }}>
          {nav.map(([to, label, icon]) => (
            <li key={to}>
              <NavLink end={to === HOME[me.role]} to={to} className={({ isActive }) => cx("flex min-h-14 flex-col items-center justify-center gap-0.5 px-1 text-[11px] font-semibold leading-tight", isActive ? "bg-ink text-bus" : "text-ink")}>
                <Icon name={icon} />
                <span className="max-w-full truncate">{label}</span>
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}
