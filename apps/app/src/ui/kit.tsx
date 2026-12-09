// House components. Hard ink borders and an offset "slip" shadow, like a paper hall pass.
import { useEffect, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { Link, NavLink, useLocation } from "react-router";
import { DEMO_ALLOWED } from "../lib/api";
import type { WorkState } from "../mocks/types";

export const cx = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(" ");

type Tone = "ink" | "bus" | "pen" | "ghost" | "go";
const tones: Record<Tone, string> = {
  ink: "bg-ink text-paper hover:bg-ink-2",
  bus: "bg-bus text-ink hover:bg-[#ffd04f]",
  pen: "bg-pen text-white hover:bg-[#a91a15]",
  go: "bg-go text-white hover:bg-[#17643a]",
  ghost: "bg-white text-ink hover:bg-bus-soft",
};
const btnBase = "inline-flex items-center justify-center gap-2 rounded-md border-2 border-ink px-4 py-2 font-semibold shadow-slip-sm transition-[transform,box-shadow] active:translate-x-[2px] active:translate-y-[2px] active:shadow-none disabled:cursor-not-allowed disabled:opacity-50 disabled:shadow-none";

export function Button({ tone = "ink", loading, disabled, className, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: Tone; loading?: boolean }) {
  return <button {...p} disabled={disabled || loading} aria-busy={loading || p["aria-busy"] || undefined} className={cx(btnBase, tones[tone], loading && "animate-pulse", className)} />;
}
export function CopyButton({ text, label = "Copy", tone = "ghost", className }: { text: string; label?: string; tone?: Tone; className?: string }) {
  const [copied, setCopied] = useState<"" | "Copied" | "Select and copy it">("");
  const copy = () => navigator.clipboard?.writeText(text).then(() => setCopied("Copied"), () => setCopied("Select and copy it")) ?? setCopied("Select and copy it");
  return (
    <span className="inline-flex items-center gap-2">
      <Button type="button" tone={tone} className={className} onClick={copy}>{copied === "Copied" ? "Copied" : label}</Button>
      <span role="status" className="text-xs text-ink-2 empty:hidden">{copied === "Select and copy it" ? copied : ""}</span>
    </span>
  );
}
export function LinkButton({ to, tone = "ink", className, children }: { to: string; tone?: Tone; className?: string; children: ReactNode }) {
  return <Link to={to} className={cx(btnBase, tones[tone], className)}>{children}</Link>;
}

export function Card({ className, children, as: As = "section" }: { className?: string; children: ReactNode; as?: "section" | "div" | "article" | "li" }) {
  return <As className={cx("rounded-lg border-2 border-ink bg-white shadow-slip", className)}>{children}</As>;
}

export function PageHeader({ kicker, title, children, level = 1 }: { kicker?: string; title: ReactNode; children?: ReactNode; level?: 1 | 2 }) {
  const H = level === 1 ? "h1" : "h2";
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        {kicker && <p className="font-mono text-xs uppercase tracking-[0.18em] text-ink-2">{kicker}</p>}
        <H className={level === 1 ? "text-3xl font-black leading-tight sm:text-4xl" : "text-2xl font-black leading-tight"}>{title}</H>
      </div>
      {children && <div className="flex flex-wrap gap-2">{children}</div>}
    </header>
  );
}

export function Stat({ label, value, hint, alert }: { label: string; value: ReactNode; hint?: ReactNode; alert?: boolean }) {
  return (
    <Card className={cx("p-4", alert && "bg-pen-soft")}>
      <p className="text-sm font-medium text-ink-2">{label}</p>
      <p className={cx("font-display text-4xl font-black tabular-nums", alert && "text-pen")}>{value}</p>
      {hint && <p className="mt-1 text-sm text-ink-2">{hint}</p>}
    </Card>
  );
}

// Each state has a colour AND a glyph so it reads without colour.
export const WORK: Record<WorkState, { label: string; short: string; glyph: string; cls: string }> = {
  assigned: { label: "Assigned", short: "Assigned", glyph: "○", cls: "bg-white text-ink border-ink" },
  in_progress: { label: "In progress", short: "On it", glyph: "◐", cls: "bg-sky-soft text-sky border-sky" },
  blocked: { label: "Blocked", short: "Stuck", glyph: "✕", cls: "bg-pen-soft text-pen border-pen" },
  submitted: { label: "Submitted", short: "Handed in", glyph: "↑", cls: "bg-bus-soft text-ink border-ink" },
  revision_requested: { label: "Needs revision", short: "Redo", glyph: "↺", cls: "bg-plum-soft text-plum border-plum" },
  completed: { label: "Done", short: "Done", glyph: "✓", cls: "bg-go-soft text-go border-go" },
};
export function StatePill({ state, className }: { state: WorkState; className?: string }) {
  const m = WORK[state];
  return (
    <span className={cx("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold whitespace-nowrap", m.cls, className)}>
      <span aria-hidden>{m.glyph}</span>{m.label}
    </span>
  );
}

export function Tag({ children, tone = "plain" }: { children: ReactNode; tone?: "plain" | "pen" | "go" | "bus" | "sky" }) {
  const t = { plain: "bg-paper text-ink-2 border-rule", pen: "bg-pen-soft text-pen border-pen", go: "bg-go-soft text-go border-go", bus: "bg-bus text-ink border-ink", sky: "bg-sky-soft text-sky border-sky" }[tone];
  return <span className={cx("inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[11px] uppercase tracking-wide", t)}>{children}</span>;
}

export function Avatar({ initials, className }: { initials: string; className?: string }) {
  return <span aria-hidden className={cx("grid size-9 shrink-0 place-items-center rounded-full border-2 border-ink bg-bus font-display text-sm font-extrabold", className)}>{initials}</span>;
}

const fieldCls = "w-full rounded-md border-2 border-ink bg-white px-3 py-2 text-base placeholder:text-ink-2/60";
export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-semibold">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-sm text-ink-2">{hint}</span>}
    </label>
  );
}
export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={cx(fieldCls, p.className)} />;
export const Select = (p: SelectHTMLAttributes<HTMLSelectElement>) => <select {...p} className={cx(fieldCls, p.className)} />;
export const Textarea = (p: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...p} className={cx(fieldCls, p.className)} />;

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="rounded-lg border-2 border-dashed border-rule p-8 text-center">
      <p className="font-display text-lg font-bold">{title}</p>
      {children && <p className="mt-1 text-ink-2">{children}</p>}
    </div>
  );
}

export const fmtDue = (t: number, now = Date.now()) => {
  const d = new Date(t), day = (x: number) => new Date(x).toDateString();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (t < now) return `${d.toLocaleDateString([], { weekday: "short" })} ${time}, now late`;
  if (day(t) === day(now)) return `today ${time}`;
  if (day(t) === day(now + 86_400_000)) return `tomorrow ${time}`;
  return d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
};

/** Plain-words error with the trace id kept copyable for support. Never leaves a blank screen. */
export function ProblemNotice({ problem, onRetry, compact }: { problem: { title: string; correlationId?: string }; onRetry?: () => void; compact?: boolean }) {
  const [copied, setCopied] = useState<"" | "Copied" | "Select and copy it">("");
  const copy = () => navigator.clipboard?.writeText(problem.correlationId!).then(() => setCopied("Copied"), () => setCopied("Select and copy it")) ?? setCopied("Select and copy it");
  return (
    <div role="alert" className={cx("rounded-md border-2 border-pen bg-pen-soft text-ink", compact ? "p-3 text-sm" : "p-5")}>
      <p className={cx("font-semibold text-pen", !compact && "text-lg")}>{problem.title}</p>
      {problem.correlationId && (
        <p className="mt-1 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-ink-2">If it keeps happening, give support this code:</span>
          <code className="rounded bg-white px-1.5 font-mono select-all">{problem.correlationId}</code>
          <button type="button" className="min-h-11 px-2 underline" onClick={copy}>Copy</button>
          <span role="status" className="text-xs text-ink-2">{copied}</span>
        </p>
      )}
      {onRetry && <Button tone="ghost" className="mt-3" type="button" onClick={onRetry}>Try again</Button>}
    </div>
  );
}

/** "1 student", "3 students". */
export const plural = (n: number, word: string) => `${n} ${n === 1 ? word : `${word}s`}`;

export function Skeleton() {
  return (
    <div aria-busy="true" aria-live="polite" className="animate-pulse space-y-4">
      <span className="sr-only">Loading</span>
      <div className="h-10 w-2/3 max-w-md rounded bg-rule/60" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{[0, 1, 2, 3].map((i) => <div key={i} className="h-28 rounded-lg bg-rule/50" />)}</div>
      <div className="h-64 rounded-lg bg-rule/40" />
    </div>
  );
}

/** A screen whose endpoint isn't on the server yet: say so plainly, and point at demo mode. */
export function NotYet({ what, needs }: { what: string; needs: string }) {
  return (
    <div className="rounded-lg border-2 border-dashed border-ink/40 bg-surface p-6">
      <p className="font-display text-lg font-bold">{what} isn't connected yet</p>
      <p className="mt-1 text-ink-2">It needs <code className="font-mono text-sm">{needs}</code> on the server.{DEMO_ALLOWED && <> To see this screen with sample data, open it with <a className="underline" href="?demo">?demo</a>.</>}</p>
    </div>
  );
}

/** Sections inside a page, as links so each has its own URL (back button and sharing work). */
export function Tabs({ items, label = "Sections" }: { items: [to: string, label: string, count?: number][]; label?: string }) {
  // On a phone the row scrolls sideways; keep the current tab in view.
  const ref = useRef<HTMLElement>(null);
  const { pathname } = useLocation();
  useEffect(() => { ref.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [pathname]);
  return (
    <nav ref={ref} aria-label={label} className="-mx-4 mb-6 overflow-x-auto border-b-2 border-ink px-4 sm:mx-0 sm:px-0">
      <ul className="flex gap-1">
        {items.map(([to, text, count], i) => (
          <li key={to}>
            <NavLink end={i === 0} to={to} className={({ isActive }) => cx("-mb-[2px] flex min-h-11 items-center gap-2 border-b-4 px-3 font-semibold whitespace-nowrap", isActive ? "border-ink" : "border-transparent text-ink-2 hover:text-ink")}>
              {text}{count ? <span className="rounded-full bg-pen px-1.5 text-xs text-white tabular-nums">{count}</span> : null}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** A side panel for detail that shouldn't take the user off the page. Native <dialog>: focus trap and Esc for free. */
export function Drawer({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const d = ref.current; if (!d) return; if (open && !d.open) d.showModal(); if (!open && d.open) d.close(); }, [open]);
  return (
    <dialog ref={ref} onClose={onClose} onClick={(e) => e.target === ref.current && onClose()} aria-label={title}
      className="m-0 ml-auto h-dvh max-h-dvh w-full max-w-lg border-l-2 border-ink bg-paper p-0 text-ink backdrop:bg-ink/40">
      <div className="flex h-full flex-col">
      <div className="flex items-center justify-between gap-3 border-b-2 border-ink bg-bus px-5 py-3">
        <h2 className="font-display text-lg font-extrabold">{title}</h2>
        <Button tone="ghost" className="px-3" onClick={onClose} aria-label="Close">Close</Button>
      </div>
      <div className="flex-1 overflow-y-auto p-5">{open && children}</div>
      </div>
    </dialog>
  );
}
