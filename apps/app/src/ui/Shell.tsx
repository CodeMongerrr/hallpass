import { useEffect } from "react";
import { NavLink, Navigate, Outlet, useNavigate } from "react-router";
import { actions, useStore } from "../lib/store";
import { DEMO } from "../lib/api";
import { signIn } from "../lib/remote";
import { useLive } from "../lib/live";
import { demoAccounts } from "../mocks/data";
import type { Role } from "../mocks/types";
import { ProblemNotice, Skeleton, Tag, cx } from "./kit";

export const HOME: Record<Role, string> = { admin: "/admin", coordinator: "/tracker", teacher: "/teacher", student: "/student", guardian: "/guardian" };

const NAV: Record<Role, [string, string][]> = {
  admin: [["/admin", "Pulse"], ["/tracker", "Tracker"], ["/admin/classes", "Classes"], ["/admin/roster", "Roster"], ["/admin/policy", "Policy"], ["/admin/audit", "Audit"]],
  // shortcut: coordinators get the tracker until the coordinator portal lands in Phase 1 (UI seat)
  coordinator: [["/tracker", "Teachers"]],
  teacher: [["/teacher", "Class board"], ["/teacher/review", "Review"], ["/teacher/new", "New work"], ["/teacher/briefing", "Briefing"], ["/tracker", "Tracker"]],
  student: [["/student", "My work"]],
  guardian: [["/guardian", "My children"]],
};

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
  if (!import.meta.env.DEV || DEMO || !me) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 bg-ink px-4 py-1.5 text-sm text-paper sm:px-8" role="region" aria-label="Testing">
      <span><span className="font-mono text-xs uppercase tracking-wider text-bus">Testing as</span> <strong>{me.name}</strong> · {me.role}</span>
      <label className="ml-auto inline-flex items-center gap-2">
        <span className="sr-only">Switch persona</span>
        <select className="tight rounded border border-paper/40 bg-ink px-2 py-1 text-sm" value={me.email ?? ""}
          onChange={async (e) => {
            const next = await signIn(e.target.value, PERSONA_PASSWORD).catch(() => null);
            if (!next) return;
            actions.signIn(next);
            nav(HOME[next.role]);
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
          const a = demoAccounts[e.target.value as Role];
          actions.signIn({ ...a, schoolId: "sch_greenfield", locale: "en" });
          nav(HOME[a.role]);
        }}
      >
        <option value="admin">Coordinator</option><option value="teacher">Teacher</option><option value="student">Student</option><option value="guardian">Guardian</option>
      </select>
    </label>
  );
}

export function Shell({ allow }: { allow: Role[] }) {
  const s = useStore(), me = s.me;
  useLive(me?.schoolId);
  useEffect(() => { void actions.boot(); }, []);
  useEffect(() => { if (me?.userId) void actions.load(); }, [me?.userId]);
  if (me === undefined) return s.sync.status === "error" && s.sync.error ? <div className="p-8"><ProblemNotice problem={s.sync.error} onRetry={() => location.reload()} /></div> : <div className="p-8"><Skeleton /></div>;
  if (!me) return <Navigate to="/login" replace />;
  if (!allow.includes(me.role)) return <Navigate to={HOME[me.role]} replace />;
  const nav = NAV[me.role];
  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[232px_1fr]">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:bg-bus focus:p-2">Skip to content</a>
      <aside className="border-b-2 border-ink bg-bus lg:sticky lg:top-0 lg:h-dvh lg:border-r-2 lg:border-b-0">
        <div className="flex items-center justify-between gap-3 px-4 py-3 lg:block lg:px-5 lg:py-6">
          <NavLink to={HOME[me.role]} className="tight"><Logo /></NavLink>
          <p className="hidden text-sm font-medium lg:mt-1 lg:block">{s.school.name}</p>
          <div className="lg:hidden"><LiveDot /></div>
        </div>
        <nav aria-label="Main" className="overflow-x-auto px-2 pb-2 lg:px-3">
          <ul className="flex gap-1 lg:flex-col">
            {nav.map(([to, label]) => (
              <li key={to}>
                <NavLink
                  end={to.split("/").length === 2}
                  to={to}
                  className={({ isActive }) => cx("flex items-center rounded-md px-3 py-2 font-semibold whitespace-nowrap", isActive ? "bg-ink text-bus" : "hover:bg-ink/10")}
                >
                  {label}
                </NavLink>
              </li>
            ))}
          </ul>
        </nav>
        <div className="hidden px-5 py-4 lg:absolute lg:bottom-0 lg:block lg:w-full">
          <p className="text-sm font-semibold">{me.name}</p>
          <button className="tight text-sm underline" onClick={() => void actions.signOut()}>Sign out</button>
        </div>
      </aside>
      <div className="min-w-0">
        <TestingAs />
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule bg-paper/90 px-4 py-2 backdrop-blur sm:px-8">
          <div className="hidden lg:block"><LiveDot /></div>
          {s.school.agentPaused && <p className="rounded bg-pen px-2 py-0.5 text-xs font-bold text-white">Agent paused: nothing is sent until a coordinator resumes it</p>}
          <div className="ml-auto flex items-center gap-3">
            {DEMO ? <><Tag tone="bus">demo data</Tag><RoleSwitch /></> : null}
            <button className="tight text-sm underline lg:hidden" onClick={() => void actions.signOut()}>Sign out</button>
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
    </div>
  );
}
