// Operations health (#88): what is affected first, then the clock, sends and model spend, with readable times.
// Real mode reads GET /ops/health (admin session); demo mode says it needs the live server.
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { ApiProblem, DEMO, api } from "../lib/api";
import { useStore } from "../lib/store";
import { ago } from "../lib/tracker";
import { Card, ProblemNotice, Tag, cx } from "../ui/kit";

type Status = "healthy" | "delayed" | "budget" | "provider" | "unknown";
type Health = {
  at: string; overall: Status;
  clock: { status: Status; lastRun: string | null; nextRun: string | null; stopped: boolean };
  sends: { status: Status; pending: number; oldestPending: string | null; heldForQuietHours: number; last24h: { sent: number; failed: number; cancelled: number } };
  inbound: { status: Status; stuck: number; deadLast24h: number };
  impact: { key: string; label: string; failed: number; late: number }[];
  jobs: { name: string; lastRun: string | null; every: string }[];
  budgets: { task: string; label: string; spentUsd: number; limitUsd: number | null; calls: number; cached: number; failed: number; status: Status; fallback: string }[];
  spentTodayUsd: number;
};

const LABEL: Record<Status, string> = { healthy: "Healthy", delayed: "Delayed", budget: "Budget limit reached", provider: "Provider unavailable", unknown: "Not known" };
const TONE: Record<Status, "go" | "bus" | "pen" | "plain"> = { healthy: "go", delayed: "bus", budget: "pen", provider: "pen", unknown: "plain" };
const when = (iso: string | null) => (iso ? `${ago(Date.parse(iso))} (${new Date(iso).toLocaleString("en-IN", { weekday: "short", hour: "numeric", minute: "2-digit" })})` : "not yet");
const usd = (n: number) => `$${n.toFixed(n < 1 ? 3 : 2)}`;

export function HealthPanel() {
  const syncAt = useStore().sync.at;
  const [h, setH] = useState<Health | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<ApiProblem | null>(null);
  const load = useCallback(() => {
    if (DEMO) return;
    setChecking(true);
    api<Health>("/ops/health").then((x) => { setH(x); setError(null); }, (e) => setError(e instanceof ApiProblem ? e : new ApiProblem("Couldn't load service health.", 0, "internal")))
      .finally(() => setChecking(false));
  }, []);
  useEffect(load, [load, syncAt]);
  if (DEMO) return <Card className="mt-6 p-5"><h2 className="text-lg font-extrabold">Service health</h2><p className="mt-1 text-sm text-ink-2">Needs the live school server.</p></Card>;
  if (error) return <div className="mt-6"><ProblemNotice compact problem={error} onRetry={load} /></div>;
  if (!h) return <p className="mt-6 text-ink-2" aria-busy="true">Checking service health…</p>;

  return (
    <Card className={cx("mt-6 p-5", h.overall !== "healthy" && "border-pen")}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-extrabold">Service health <Tag tone={TONE[h.overall]}>{LABEL[h.overall]}</Tag></h2>
        <p className="text-sm text-ink-2">Checked {ago(Date.parse(h.at))}. <button type="button" disabled={checking} aria-busy={checking || undefined} className="min-h-11 px-1 underline disabled:opacity-50" onClick={load}>{checking ? "Checking…" : "Check again"}</button></p>
      </div>

      <h3 className="mt-4 font-semibold">What's affected</h3>
      {h.impact.length === 0 ? <p className="text-sm text-ink-2">Nothing. Every school workflow is sending normally.</p> : (
        <ul className="mt-1 space-y-1 text-sm">
          {h.impact.map((x) => <li key={x.key}><span className="font-semibold">{x.label}</span>: {[x.late ? `${x.late} waiting longer than 10 minutes` : "", x.failed ? `${x.failed} failed today` : ""].filter(Boolean).join(", ")}</li>)}
        </ul>
      )}
      <p className="mt-1 text-sm"><Link className="inline-flex min-h-11 items-center underline" to="/admin/operations/audit">Follow an action in Activity</Link></p>

      <dl className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        <div><dt className="font-semibold">Scheduled jobs <Tag tone={TONE[h.clock.status]}>{LABEL[h.clock.status]}</Tag></dt>
          <dd className="text-ink-2">{h.clock.stopped ? "Stopped by support. " : ""}Last run {when(h.clock.lastRun)}; next {h.clock.nextRun ? when(h.clock.nextRun) : "not scheduled"}.</dd></div>
        <div><dt className="font-semibold">Outgoing messages <Tag tone={TONE[h.sends.status]}>{LABEL[h.sends.status]}</Tag></dt>
          <dd className="text-ink-2">{h.sends.pending} waiting{h.sends.oldestPending ? `, oldest since ${when(h.sends.oldestPending)}` : ""}; {h.sends.heldForQuietHours} held for quiet hours. Last 24 h: {h.sends.last24h.sent} accepted by the platform, {h.sends.last24h.failed} failed, {h.sends.last24h.cancelled} dropped as no longer needed.</dd></div>
        <div><dt className="font-semibold">Incoming messages <Tag tone={TONE[h.inbound.status]}>{LABEL[h.inbound.status]}</Tag></dt>
          <dd className="text-ink-2">{h.inbound.stuck} not handled after 10 minutes; {h.inbound.deadLast24h} gave up today.</dd></div>
      </dl>

      <h3 className="mt-4 font-semibold">Last run by job</h3>
      <ul className="mt-1 text-sm text-ink-2">{h.jobs.map((j) => <li key={j.name}>{j.name} (every {j.every}): {when(j.lastRun)}</li>)}</ul>

      <h3 className="mt-4 font-semibold">AI use today <span className="font-normal text-ink-2">{usd(h.spentTodayUsd)} in all</span></h3>
      <ul className="mt-1 space-y-2 text-sm">
        {h.budgets.map((b) => (
          <li key={b.task}>
            <p><span className="font-semibold">{b.label}</span> <Tag tone={TONE[b.status]}>{LABEL[b.status]}</Tag> {usd(b.spentUsd)}{b.limitUsd !== null ? ` of ${usd(b.limitUsd)}` : " (no daily limit set)"} · {b.calls} calls, {b.cached} from cache{b.failed ? `, ${b.failed} failed` : ""}</p>
            {b.limitUsd !== null && (
              <div className="mt-1 h-2 w-full max-w-sm rounded bg-rule" role="img" aria-label={`${Math.round(Math.min(1, b.spentUsd / b.limitUsd) * 100)}% of the daily limit used`}>
                <div className={cx("h-2 rounded", b.status === "budget" ? "bg-pen" : "bg-ink")} style={{ width: `${Math.min(100, (b.spentUsd / b.limitUsd) * 100)}%` }} />
              </div>
            )}
            {b.status !== "healthy" && <p className="text-ink-2">Still works: {b.fallback}</p>}
          </li>
        ))}
      </ul>
    </Card>
  );
}
