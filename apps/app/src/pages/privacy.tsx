// #89 Settings → Data & privacy: what is kept and for how long, holds, and three previewed jobs (cleanup, a student's
// export, a staff member's offboarding). Every job shows its plan first; nothing changes until "Run" is pressed.
import { useEffect, useState } from "react";
import type { DataJob, PrivacyOverview } from "../../worker/api/types";
import { ApiProblem, api, useMutation } from "../lib/api";
import { useStore } from "../lib/store";
import { Button, Field, Input, PageHeader, ProblemNotice, Select, Skeleton, Tag } from "../ui/kit";
import { SettingsTabs } from "./channels";

const ACTION = { keep: "Kept", redact: "Personal part removed", delete: "Deleted" } as const;
const when = (iso: string) => new Date(iso).toLocaleString([], { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const plain = (o: unknown): string => Object.entries((o ?? {}) as Record<string, unknown>)
  .map(([k, v]): string => `${k.replace(/([A-Z])/g, " $1").replace(/_/g, " ").toLowerCase()}: ${typeof v === "object" && v ? plain(v) : String(v)}`).join("; ");

export function AdminPrivacy() {
  const s = useStore();
  const [data, setData] = useState<PrivacyOverview>();
  const [error, setError] = useState<ApiProblem>();
  const [job, setJob] = useState<DataJob>();
  const [hold, setHold] = useState({ category: "", reason: "" });
  const [studentId, setStudentId] = useState("");
  const [userId, setUserId] = useState("");
  const load = () => api<PrivacyOverview>("/api/privacy").then((d) => { setData(d); setError(undefined); },
    (e) => setError(e instanceof ApiProblem ? e : new ApiProblem("Couldn't load data and privacy settings.", 0, "unknown")));
  useEffect(() => { void load(); }, []);
  const preview = useMutation(async (idemKey, path: string, body?: unknown) => setJob(await api<DataJob>(path, { method: "POST", idemKey, body: body ?? {} })));
  const run = useMutation(async (idemKey, id: string) => { setJob(await api<DataJob>(`/api/privacy/jobs/${id}/run`, { method: "POST", idemKey, body: {} })); await load(); });
  const addHold = useMutation(async (idemKey) => { await api("/api/privacy/holds", { method: "POST", idemKey, body: hold }); setHold({ category: "", reason: "" }); await load(); });
  const release = useMutation(async (idemKey, id: string) => { await api(`/api/privacy/holds/${id}/release`, { method: "POST", idemKey, body: {} }); await load(); });
  const problem = error ?? preview.error ?? run.error ?? addHold.error ?? release.error;
  const cleanable = data?.categories.filter((c) => c.action !== "keep") ?? [];
  const JOB = { cleanup: "Cleanup", export: "Student export", offboard: "Offboarding" } as const;
  return (
    <>
      <PageHeader title="Settings" /><SettingsTabs />
      {problem && <div className="mb-4"><ProblemNotice problem={problem} onRetry={error ? () => void load() : undefined} /></div>}
      {!data ? !error && <Skeleton /> : <div className="max-w-4xl space-y-6">
        <section className="overflow-x-auto rounded-xl border border-rule bg-white p-5">
          <h2 className="text-lg font-bold">What Hallpass keeps</h2>
          <p className="mb-3 text-sm text-ink-2">Cleanup only runs when an admin runs it here; nothing is removed on a schedule. A change to a window applies to older records the next time cleanup runs.</p>
          <table className="w-full text-left text-sm"><thead><tr className="text-ink-2"><th className="py-1 pr-3">Data</th><th className="pr-3">Kept</th><th className="pr-3">Then</th><th>Due now</th></tr></thead>
            <tbody>{data.categories.map((c) => <tr key={c.key} className="border-t border-rule align-top">
              <td className="py-2 pr-3"><strong>{c.label}</strong><span className="block text-ink-2">{c.holds}</span><span className="block text-ink-2">{c.note}</span></td>
              <td className="py-2 pr-3">{c.windowDays === null ? "While the school uses Hallpass" : `${c.windowDays} ${c.windowDays === 1 ? "day" : "days"}`}</td>
              <td className="py-2 pr-3">{ACTION[c.action]}</td>
              <td className="py-2">{c.held ? <Tag tone="pen">on hold</Tag> : c.due ?? "—"}</td>
            </tr>)}</tbody></table>
        </section>

        <section className="rounded-xl border border-rule bg-white p-5">
          <h2 className="text-lg font-bold">Holds</h2>
          <p className="mb-3 text-sm text-ink-2">A hold keeps a category out of cleanup, for an investigation or an appeal, until you release it.</p>
          {data.holds.length > 0 && <ul className="mb-3 divide-y divide-rule">{data.holds.map((h) => <li key={h.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span><strong>{data.categories.find((c) => c.key === h.category)?.label}</strong> · {h.reason} <span className="text-ink-2">since {when(h.createdAt)}</span></span>
            <Button tone="ghost" disabled={release.pending} onClick={() => void release.run(h.id)}>Release</Button></li>)}</ul>}
          <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); void addHold.run(); }}>
            <Field label="Category"><Select value={hold.category} onChange={(e) => setHold({ ...hold, category: e.target.value })}><option value="">Choose</option>{cleanable.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}</Select></Field>
            <Field label="Why"><Input value={hold.reason} maxLength={200} onChange={(e) => setHold({ ...hold, reason: e.target.value })} /></Field>
            <Button disabled={!hold.category || !hold.reason.trim() || addHold.pending}>Add hold</Button>
          </form>
        </section>

        <section className="rounded-xl border border-rule bg-white p-5">
          <h2 className="text-lg font-bold">Run a job</h2>
          <p className="mb-3 text-sm text-ink-2">Each job shows what it will do first. Run it from the preview within an hour.</p>
          <div className="flex flex-wrap items-end gap-3">
            <Button tone="ghost" disabled={preview.pending} onClick={() => void preview.run("/api/privacy/cleanup")}>Preview cleanup</Button>
            <Field label="Export a student's records"><Select value={studentId} onChange={(e) => setStudentId(e.target.value)}><option value="">Choose a student</option>{s.students.map((st) => <option key={st.id} value={st.id}>{st.name}</option>)}</Select></Field>
            <Button tone="ghost" disabled={!studentId || preview.pending} onClick={() => void preview.run("/api/privacy/exports", { studentId })}>Preview export</Button>
            <Field label="Offboard a staff member"><Select value={userId} onChange={(e) => setUserId(e.target.value)}><option value="">Choose a person</option>{s.teachers.map((tc) => <option key={tc.id} value={tc.id}>{tc.name}</option>)}</Select></Field>
            <Button tone="ghost" disabled={!userId || preview.pending} onClick={() => void preview.run("/api/privacy/offboard", { userId })}>Preview offboarding</Button>
          </div>
          {job && <div className="mt-4 rounded-md border-2 border-ink bg-paper p-4 text-sm" aria-live="polite">
            <p className="font-semibold">{JOB[job.kind]} · {job.state === "previewed" ? <Tag tone="bus">Preview, nothing changed yet</Tag> : job.state === "done" ? <Tag tone="go">Done</Tag> : <Tag tone="pen">Partly done</Tag>}</p>
            <p className="mt-1">{job.state === "previewed" ? "Will do: " : "Planned: "}{plain(job.plan)}</p>
            {job.result && <p className="mt-1">Result: {plain(job.result)}</p>}
            {job.state === "failed" && <p className="mt-1 text-pen">Some parts didn't finish. Running it again picks up only what is still due.</p>}
            <div className="mt-3 flex flex-wrap items-center gap-3">
              {job.state !== "done" && <Button tone={job.kind === "offboard" ? "pen" : "bus"} disabled={run.pending} onClick={() => void run.run(job.id)}>{run.pending ? "Running…" : job.kind === "offboard" ? "Offboard now" : job.kind === "export" ? "Create export" : "Run cleanup"}</Button>}
              {job.downloadable && <a className="inline-flex min-h-11 items-center underline" href={`/api/privacy/jobs/${job.id}/download`}>Download (until {when(job.expiresAt)})</a>}
              <span className="text-ink-2">Reference {job.id.slice(0, 8)}</span>
            </div>
          </div>}
        </section>

        {data.jobs.length > 0 && <section className="rounded-xl border border-rule bg-white p-5">
          <h2 className="text-lg font-bold">Receipts</h2>
          <ul className="mt-2 divide-y divide-rule text-sm">{data.jobs.map((j) => <li key={j.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span>{JOB[j.kind]} · {j.state} · {when(j.ranAt ?? j.createdAt)} <span className="text-ink-2">ref {j.id.slice(0, 8)}</span></span>
            {j.downloadable && <a className="underline" href={`/api/privacy/jobs/${j.id}/download`}>Download</a>}</li>)}</ul>
        </section>}
      </div>}
    </>
  );
}
