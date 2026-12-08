import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import type { AuditEvent, TraceWhy } from "../../worker/api/types";
import { WORKFLOWS, describeActivity, statusOf, workflowOf, type Workflow } from "../lib/activity";
import { ApiProblem, DEMO, api, mockRequest } from "../lib/api";
import { useStore } from "../lib/store";
import { Button, Card, Empty, Field, Input, PageHeader, ProblemNotice, Select, Skeleton, Tag, cx } from "../ui/kit";
import { OpsHeader } from "./admin";

type Event = Pick<AuditEvent, "id" | "correlationId" | "action" | "actorKind" | "outcome" | "actorName"> & {
  at: number; classId?: string; detail?: unknown;
};
const url = "/admin/operations/activity";
const PAGE = 200;
const eventUrl = (reference: string) => `${url}/${encodeURIComponent(reference)}`;
const needsAttention = (event: Event) => event.outcome === "denied" || event.outcome === "failed";
const keyEvent = (events: Event[]) => events.find(needsAttention) ?? events[events.length - 1]!;
const prettyTime = (at: number, timezone: string) => new Intl.DateTimeFormat(undefined, {
  timeZone: timezone, dateStyle: "medium", timeStyle: "short",
}).format(at);
const classFor = (event: AuditEvent) => event.resourceKind === "class" ? event.resourceId ?? undefined : undefined;
const toEvent = (e: AuditEvent): Event => ({
  id: e.id, correlationId: e.correlationId, at: Date.parse(e.at), actorKind: e.actorKind,
  actorName: e.actorName, action: e.action, outcome: e.outcome, detail: e.detail, classId: classFor(e),
});
const asProblem = (e: unknown) => e instanceof ApiProblem ? e : new ApiProblem("Couldn’t load this activity.", 0, "unknown");

/** Recent activity, newest first, with "Load older" pages. Or one reference's events, in order. */
function useActivity(reference?: string) {
  const { audit, sync } = useStore();
  const [state, setState] = useState<{ key?: string; events?: Event[]; error?: ApiProblem; more: boolean; loadingMore: boolean }>({ more: false, loadingMore: false });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (DEMO) return;
    let active = true;
    const query = reference ? `correlationId=${encodeURIComponent(reference)}&limit=500` : `limit=${PAGE}`;
    api<AuditEvent[]>(`/api/audit?${query}`).then(
      (events) => { if (active) setState({ key: reference, events: events.map(toEvent), more: !reference && events.length === PAGE, loadingMore: false }); },
      (failure) => { if (active) setState({ key: reference, error: asProblem(failure), more: false, loadingMore: false }); },
    );
    return () => { active = false; };
  }, [reference, retry, sync.at]);
  const loadOlder = async () => {
    const oldest = state.events?.reduce((m, e) => Math.min(m, e.at), Infinity);
    if (!oldest || !Number.isFinite(oldest)) return;
    setState((s) => ({ ...s, loadingMore: true }));
    try {
      const older = (await api<AuditEvent[]>(`/api/audit?limit=${PAGE}&before=${encodeURIComponent(new Date(oldest).toISOString())}`)).map(toEvent);
      setState((s) => ({ ...s, events: [...(s.events ?? []), ...older.filter((e) => !s.events?.some((x) => x.id === e.id))], more: older.length === PAGE, loadingMore: false }));
    } catch (e) { setState((s) => ({ ...s, error: asProblem(e), loadingMore: false })); }
  };
  if (DEMO) return { events: audit.filter((event) => !reference || event.correlationId === reference) as Event[], error: undefined, more: false, loadingMore: false, loadOlder, reload: () => {} };
  const current = state.key === reference ? state : undefined;
  return { events: current?.events, error: current?.error, more: !!current?.more, loadingMore: !!current?.loadingMore, loadOlder,
    reload: () => { setState({ more: false, loadingMore: false }); setRetry((x) => x + 1); } };
}

function group(events: Event[]) {
  const chains = new Map<string, Event[]>();
  for (const event of [...events].sort((a, b) => a.at - b.at)) {
    const chain = chains.get(event.correlationId);
    if (chain) chain.push(event);
    else chains.set(event.correlationId, [event]);
  }
  return [...chains.values()].sort((a, b) => b[b.length - 1]!.at - a[a.length - 1]!.at);
}

/** A 403 is its own state: say who can see this, not "something went wrong". */
function Failure({ error, onRetry }: { error: ApiProblem; onRetry: () => void }) {
  if (error.status === 403) return <Empty title="Only school admins can see this">Ask an admin if you need to know what happened.</Empty>;
  return <ProblemNotice problem={error} onRetry={onRetry} />;
}

const DAYS = { 1: "Today", 7: "Last 7 days", 30: "Last 30 days", 0: "Everything loaded" } as const;
const OUTCOMES = { all: "Any outcome", attention: "Needs attention", ok: "Completed", skipped: "No action needed" } as const;

export function Activity() {
  const { school, classes } = useStore();
  const [search, setSearch] = useState("");
  const [days, setDays] = useState<keyof typeof DAYS>(7);
  const [outcome, setOutcome] = useState<keyof typeof OUTCOMES>("all");
  const [workflow, setWorkflow] = useState<Workflow | "all">("all");
  const { events, error, reload, more, loadingMore, loadOlder } = useActivity();
  const query = search.trim().toLowerCase();
  const since = days ? Date.now() - days * 86_400_000 : 0;
  const show = (event: Event) => describeActivity(event, classes.find((cls) => cls.id === event.classId)?.name);
  const entries = group(events ?? []).filter((chain) => {
    const key = keyEvent(chain);
    if (chain[chain.length - 1]!.at < since) return false;
    if (outcome === "attention" ? !chain.some(needsAttention) : outcome !== "all" && key.outcome !== outcome) return false;
    if (workflow !== "all" && !chain.some((e) => workflowOf(e.action) === workflow)) return false;
    return !query || chain.some((event) => {
      const { sentence, note } = show(event);
      return `${sentence} ${note ?? ""} ${statusOf(event).label} ${event.correlationId}`.toLowerCase().includes(query);
    });
  });
  const filtered = !!query || outcome !== "all" || workflow !== "all" || days !== 0;
  return (
    <>
      <OpsHeader />
      <PageHeader level={2} title="Activity" />
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="col-span-2 lg:col-span-1"><Field label="Search"><Input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, action, or reference" /></Field></div>
        <Field label="When"><Select value={days} onChange={(e) => setDays(Number(e.target.value) as keyof typeof DAYS)}>{Object.entries(DAYS).reverse().map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
        <Field label="Outcome"><Select value={outcome} onChange={(e) => setOutcome(e.target.value as keyof typeof OUTCOMES)}>{Object.entries(OUTCOMES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
        <div className="col-span-2 lg:col-span-1"><Field label="Workflow"><Select value={workflow} onChange={(e) => setWorkflow(e.target.value as Workflow | "all")}><option value="all">All workflows</option>{Object.entries(WORKFLOWS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field></div>
      </div>
      {error && !events ? <Failure error={error} onRetry={reload} /> : !events ? <Skeleton /> : (
        <>
          {entries.length === 0
            ? <Empty title={events.length ? "Nothing matches these filters" : "No activity yet"}>{events.length > 0 ? (more ? "Try another filter, or load older activity below." : "Try another filter or a longer time range.") : "Actions people and Hallpass take will show here."}</Empty>
            : (
              <ol aria-label="Recent activity" className="divide-y divide-rule overflow-hidden rounded-xl border border-rule bg-white">
                {entries.map((chain) => {
                  const event = keyEvent(chain), { sentence, note } = show(event), status = statusOf(event);
                  return <li key={event.correlationId}>
                    <Link to={eventUrl(event.correlationId)} className="grid gap-2 px-4 py-3.5 hover:bg-bus-soft sm:grid-cols-[minmax(0,1fr)_11rem_9rem] sm:items-center">
                      <div className="min-w-0">
                        <p className="break-words font-semibold">{sentence}</p>
                        {note && <p className="mt-0.5 text-sm text-ink-2">{note}</p>}
                        <p className="mt-0.5 text-xs text-ink-2">{WORKFLOWS[workflowOf(event.action)]}{chain.length > 1 ? ` · ${chain.length} steps` : ""}</p>
                      </div>
                      <time dateTime={new Date(event.at).toISOString()} className="text-sm tabular-nums text-ink-2">{prettyTime(event.at, school.timezone)}</time>
                      <span className="sm:justify-self-end"><Tag tone={status.tone}>{status.label}</Tag></span>
                    </Link>
                  </li>;
                })}
              </ol>
            )}
          {error && <div className="mt-4"><ProblemNotice compact problem={error} onRetry={() => void loadOlder()} /></div>}
          {more && <Button tone="ghost" className="mt-4" disabled={loadingMore} onClick={() => void loadOlder()}>{loadingMore ? "Loading older activity…" : "Load older activity"}</Button>}
          {!more && filtered && events.length > 0 && <p className="mt-4 text-sm text-ink-2">That's everything Hallpass has kept for this school.</p>}
        </>
      )}
    </>
  );
}

function useWhy(cid: string, events: Event[] | undefined) {
  const [state, setState] = useState<{ status: "idle" | "loading" | "ok" | "error"; why?: TraceWhy; error?: ApiProblem }>({ status: "idle" });
  const ask = async () => {
    setState({ status: "loading" });
    try {
      const why = DEMO
        ? await mockRequest<TraceWhy>(() => ({ text: events!.map((e) => describeActivity(e).sentence).join(" "), source: "template", decidingEventId: keyEvent(events!).id }), 700)
        : await api<TraceWhy>(`/api/trace/${encodeURIComponent(cid)}/why`);
      setState({ status: "ok", why });
    } catch (e) {
      setState({ status: "error", error: asProblem(e) });
    }
  };
  useEffect(() => setState({ status: "idle" }), [cid]);
  return { ...state, ask };
}

export function ActivityDetails() {
  const { cid = "" } = useParams();
  const { school, classes } = useStore();
  const { events, error, reload } = useActivity(cid);
  const why = useWhy(cid, events);
  const [copyStatus, setCopyStatus] = useState("");
  useEffect(() => { setCopyStatus(""); }, [cid]);
  return (
    <>
      <Link to={url} className="inline-flex min-h-11 items-center text-sm font-semibold underline">← Activity</Link>
      <PageHeader title="What happened">
        {events && events.length > 0 && <Button tone="bus" disabled={why.status === "loading"} aria-controls="why-answer" onClick={() => void why.ask()}>{why.status === "loading" ? "Working it out…" : why.status === "ok" ? "Ask again" : "Why did this happen?"}</Button>}
      </PageHeader>
      {error ? <Failure error={error} onRetry={reload} /> : !events ? <Skeleton /> : !events.length ?
        <Empty title="This activity isn't here">The reference may be mistyped, from another school, or older than Hallpass keeps. <Link className="underline" to={url}>Go to Activity</Link> to search.</Empty> : (
          <div className="max-w-3xl space-y-4">
            <div id="why-answer" aria-live="polite">
              {why.status === "ok" && why.why && (
                <Card className="bg-bus-soft p-5" as="div">
                  <p className="text-lg leading-relaxed">{why.why.text}</p>
                  <p className="mt-2 text-xs text-ink-2">{why.why.source === "model" ? "Written from the steps below; check the highlighted step." : "Built from the steps below."}</p>
                </Card>
              )}
              {why.status === "error" && why.error && <ProblemNotice compact problem={{ ...why.error, title: `Couldn't explain this one; every step is below. ${why.error.title}` }} onRetry={() => void why.ask()} />}
            </div>
            <div className="overflow-hidden rounded-xl border border-rule bg-white">
              <ol className="divide-y divide-rule" aria-label="Steps in order">
                {events.map((event) => {
                  const { sentence, note } = describeActivity(event, classes.find((cls) => cls.id === event.classId)?.name);
                  const status = statusOf(event), deciding = why.why?.decidingEventId === event.id;
                  return <li key={event.id} aria-current={deciding ? "step" : undefined} className={cx("flex flex-wrap justify-between gap-2 p-4", deciding && "bg-pen-soft")}>
                    <div className="min-w-0">
                      {deciding && <p className="font-mono text-[11px] font-semibold uppercase tracking-wider text-pen">Deciding step</p>}
                      <p className="break-words font-semibold">{sentence}</p>{note && <p className="text-sm text-ink-2">{note}</p>}
                      <time dateTime={new Date(event.at).toISOString()} className="text-sm text-ink-2">{prettyTime(event.at, school.timezone)}</time>
                    </div>
                    <div><Tag tone={status.tone}>{status.label}</Tag></div>
                  </li>;
                })}
              </ol>
              <details className="border-t border-rule px-4 py-3 text-sm">
                <summary className="flex min-h-11 cursor-pointer items-center font-semibold">For support</summary>
                <p className="text-ink-2">If you contact support about this, send them this reference.</p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <span className="break-all select-all font-mono">{cid}</span>
                  <Button tone="ghost" onClick={async () => { try { await navigator.clipboard.writeText(cid); setCopyStatus("Copied"); } catch { setCopyStatus("Select the reference to copy it."); } }}>Copy reference</Button>
                  <span role="status">{copyStatus}</span>
                </div>
              </details>
            </div>
          </div>
        )}
    </>
  );
}
