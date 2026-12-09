// Today at school (#86): the same briefing staff get in chat each morning, with links to where each thing is done,
// and its settings. Reads GET /api/briefing; settings PATCH /api/briefing/settings.
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { ApiProblem, DEMO, api, useMutation } from "../lib/api";
import { Button, Card, Empty, PageHeader, ProblemNotice, Select, Skeleton } from "../ui/kit";

type Item = { text: string; href?: string };
type Data = { briefing: { date: string; changes: Item[]; sections: { key: string; title: string; items: Item[] }[]; empty: boolean }; settings: { on: boolean; at: string } };
const TIMES = ["06:30", "06:45", "07:00", "07:15", "07:30", "07:45", "08:00", "08:15", "08:30"];

const Line = ({ i }: { i: Item }) => (i.href ? <Link className="inline-flex min-h-11 items-center underline" to={i.href}>{i.text}</Link> : <span>{i.text}</span>);

export function BriefingPage() {
  const [d, setD] = useState<Data | null>(null);
  const [error, setError] = useState<ApiProblem | null>(null);
  const load = useCallback(() => {
    if (DEMO) return;
    api<Data>("/api/briefing").then((x) => { setD(x); setError(null); }, (e) => setError(e instanceof ApiProblem ? e : new ApiProblem("Couldn't load today's briefing.", 0, "internal")));
  }, []);
  useEffect(load, [load]);
  const save = useMutation((idemKey: string, s: { on?: boolean; at?: string }) => api<Data["settings"]>("/api/briefing/settings", { method: "PATCH", body: s, idemKey }).then((settings) => setD((x) => (x ? { ...x, settings } : x))));

  if (DEMO) return <><PageHeader title="Today at school" /><Empty title="Needs the live school server" /></>;
  if (error) return <><PageHeader title="Today at school" /><ProblemNotice problem={error} onRetry={load} /></>;
  if (!d) return <><PageHeader title="Today at school" /><Skeleton /></>;
  const b = d.briefing;
  return (
    <>
      <PageHeader title="Today at school" />
      {b.empty && !b.sections.length ? <Empty title="Nothing needs you today" /> : (
        <div className="space-y-4">
          {b.changes.length > 0 && (
            <Card className="border-pen p-5"><h2 className="font-extrabold">New since your last briefing</h2>
              <ul className="mt-2 space-y-1">{b.changes.map((i) => <li key={i.text}><Line i={i} /></li>)}</ul></Card>
          )}
          {b.sections.map((s) => (
            <Card key={s.key} className="p-5"><h2 className="font-extrabold">{s.title}</h2>
              <ul className="mt-2 space-y-1">{s.items.map((i) => <li key={i.text}><Line i={i} /></li>)}</ul></Card>
          ))}
        </div>
      )}
      <Card className="mt-6 max-w-xl p-5">
        <h2 className="font-extrabold">Daily briefing</h2>
        <p className="mt-1 text-sm text-ink-2">It arrives on your main chat account only on days something needs you. Turning it off doesn't stop urgent messages.</p>
        {save.error && <div className="mt-2"><ProblemNotice compact problem={save.error} /></div>}
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button type="button" tone={d.settings.on ? "ghost" : "ink"} loading={save.pending && save.pendingArgs?.[0]?.on !== undefined} disabled={save.pending} onClick={() => void save.run({ on: !d.settings.on })}>{save.pending && save.pendingArgs?.[0]?.on !== undefined ? "Saving…" : d.settings.on ? "Turn off" : "Turn on"}</Button>
          <label className="flex items-center gap-2 text-sm">Time
            <Select value={d.settings.at} disabled={save.pending || !d.settings.on} onChange={(e) => void save.run({ at: e.target.value })}>
              {TIMES.map((t) => <option key={t} value={t}>{t}</option>)}
            </Select>
          </label>
          {save.pending && save.pendingArgs?.[0]?.at !== undefined && <span role="status" className="text-sm text-ink-2">Saving…</span>}
        </div>
      </Card>
    </>
  );
}
