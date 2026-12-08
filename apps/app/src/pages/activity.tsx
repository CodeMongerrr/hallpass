import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import type { AuditEvent } from "../../worker/api/types";
import { activityStatus, describeActivity } from "../lib/activity";
import { ApiProblem, DEMO, api } from "../lib/api";
import { useStore } from "../lib/store";
import { Button, Empty, Field, Input, PageHeader, ProblemNotice, Skeleton, Tag } from "../ui/kit";
import { OpsHeader } from "./admin";

type Event = Pick<AuditEvent, "id" | "correlationId" | "action" | "actorKind" | "outcome" | "actorName"> & {
  at: number; classId?: string; detail?: unknown;
};
const url = "/admin/operations/activity";
const eventUrl = (reference: string) => `${url}/${encodeURIComponent(reference)}`;
const needsAttention = (event: Event) => event.outcome === "denied" || event.outcome === "failed";
const keyEvent = (events: Event[]) => events.find(needsAttention) ?? events[0]!;
const prettyTime = (at: number, timezone: string) => new Intl.DateTimeFormat(undefined, {
  timeZone: timezone, dateStyle: "medium", timeStyle: "short",
}).format(at);
const classFor = (event: AuditEvent) => event.resourceKind === "class" ? event.resourceId ?? undefined : undefined;

function useActivity(reference?: string): { events?: Event[]; error?: ApiProblem; reload(): void } {
  const { audit, sync } = useStore();
  const [state, setState] = useState<{ key?: string; events?: Event[]; error?: ApiProblem }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (DEMO) return;
    let active = true;
    const query = reference ? `correlationId=${encodeURIComponent(reference)}&limit=500` : "limit=200";
    api<AuditEvent[]>(`/api/audit?${query}`).then(
      (events) => {
        if (active) setState({ key: reference, events: events.map((e) => ({
          id: e.id, correlationId: e.correlationId, at: Date.parse(e.at), actorKind: e.actorKind,
          actorName: e.actorName, action: e.action, outcome: e.outcome, detail: e.detail, classId: classFor(e),
        })) });
      },
      (failure) => {
        if (active) setState({ key: reference, error: failure instanceof ApiProblem ? failure : new ApiProblem("Couldn’t load this activity.", 0, "unknown") });
      },
    );
    return () => { active = false; };
  }, [reference, retry, sync.at]);
  if (DEMO) return { events: audit.filter((event) => !reference || event.correlationId === reference), error: undefined, reload: () => {} };
  const current = state?.key === reference ? state : undefined;
  return { events: current?.events, error: current?.error, reload: () => { setState(undefined); setRetry((x) => x + 1); } };
}

function group(events: Event[]) {
  const chains = new Map<string, Event[]>();
  for (const event of [...events].sort((a, b) => a.at - b.at)) {
    const chain = chains.get(event.correlationId);
    if (chain) chain.push(event);
    else chains.set(event.correlationId, [event]);
  }
  return [...chains.values()].sort((a, b) => keyEvent(b).at - keyEvent(a).at);
}

export function Activity() {
  const { school, classes } = useStore();
  const [search, setSearch] = useState("");
  const [attention, setAttention] = useState(false);
  const { events, error, reload } = useActivity();
  const query = search.trim().toLowerCase();
  const show = (event: Event) => describeActivity(event, classes.find((cls) => cls.id === event.classId)?.name);
  const entries = group(events ?? []).filter((chain) => (!attention || chain.some(needsAttention)) &&
    (!query || chain.some((event) => {
      const { sentence, note } = show(event);
      return `${sentence} ${note ?? ""} ${activityStatus[event.outcome].label} ${event.correlationId}`.toLowerCase().includes(query);
    })));
  return (
    <>
      <OpsHeader />
      <PageHeader level={2} title="Activity" />
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="w-full max-w-sm"><Field label="Search activity"><Input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, action, or reference" /></Field></div>
        <Button tone={attention ? "ink" : "ghost"} aria-pressed={attention} onClick={() => setAttention(!attention)}>Needs attention</Button>
      </div>
      {error ? <ProblemNotice problem={error} onRetry={reload} /> : !events ? <Skeleton /> : entries.length === 0 ?
        <Empty title={events.length ? "No matching activity" : "No activity yet"}>{events.length > 0 && "Try a different search or clear the filter."}</Empty> : (
          <ol aria-label="Recent activity" className="divide-y divide-rule overflow-hidden rounded-xl border border-rule bg-white">
            {entries.map((chain) => {
              const event = keyEvent(chain), { sentence, note } = show(event), status = activityStatus[event.outcome];
              return <li key={event.correlationId}>
                <Link to={eventUrl(event.correlationId)} className="grid gap-2 px-4 py-3.5 hover:bg-bus-soft sm:grid-cols-[minmax(0,1fr)_11rem_6rem] sm:items-center">
                  <div className="min-w-0"><p className="break-words font-semibold">{sentence}</p>{note && <p className="mt-0.5 text-sm text-ink-2">{note}</p>}</div>
                  <time dateTime={new Date(event.at).toISOString()} className="text-sm tabular-nums text-ink-2">{prettyTime(event.at, school.timezone)}</time>
                  <span className="sm:justify-self-end"><Tag tone={status.tone}>{status.label}</Tag></span>
                </Link>
              </li>;
            })}
          </ol>
        )}
    </>
  );
}

export function ActivityDetails() {
  const { cid = "" } = useParams();
  const { school, classes } = useStore();
  const { events, error, reload } = useActivity(cid);
  const [copyStatus, setCopyStatus] = useState("");
  useEffect(() => { setCopyStatus(""); }, [cid]);
  return (
    <>
      <Link to={url} className="inline-flex items-center text-sm font-semibold underline">Back to Activity</Link>
      <PageHeader title="Activity details" />
      {error ? <ProblemNotice problem={error} onRetry={reload} /> : !events ? <Skeleton /> : !events.length ?
        <Empty title="Activity not found">Check the reference and try again.</Empty> : (
          <div className="max-w-3xl overflow-hidden rounded-xl border border-rule bg-white">
            <ol className="divide-y divide-rule" aria-label="What happened">
              {events.map((event) => {
                const { sentence, note } = describeActivity(event, classes.find((cls) => cls.id === event.classId)?.name);
                const status = activityStatus[event.outcome];
                return <li key={event.id} className="flex flex-wrap justify-between gap-2 p-4">
                  <div className="min-w-0"><p className="break-words font-semibold">{sentence}</p>{note && <p className="text-sm text-ink-2">{note}</p>}
                    <time dateTime={new Date(event.at).toISOString()} className="text-sm text-ink-2">{prettyTime(event.at, school.timezone)}</time>
                  </div>
                  <div><Tag tone={status.tone}>{status.label}</Tag></div>
                </li>;
              })}
            </ol>
            <details className="border-t border-rule px-4 py-3 text-sm">
              <summary className="cursor-pointer font-semibold">Support reference</summary>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span className="break-all select-all">{cid}</span>
                <Button tone="ghost" onClick={async () => { try { await navigator.clipboard.writeText(cid); setCopyStatus("Copied"); } catch { setCopyStatus("Select the reference to copy it."); } }}>Copy reference</Button>
                <span role="status">{copyStatus}</span>
              </div>
            </details>
          </div>
        )}
    </>
  );
}
