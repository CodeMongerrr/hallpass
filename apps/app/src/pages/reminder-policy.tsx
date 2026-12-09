import { useCallback, useEffect, useState } from "react";
import type { PolicySimulation, ReminderPolicy, ReminderPolicyInput, ReminderSettings } from "../../worker/api/types";
import type { PolicyDraft } from "../../worker/api/policy-draft";
import { ApiProblem, api, useMutation } from "../lib/api";
import { Button, Field, Input, PageHeader, ProblemNotice, Select, Skeleton, Tag } from "../ui/kit";

const hourFields = [
  ["firstNudgeH", "First student reminder, hours before due"],
  ["secondNudgeH", "Second student reminder, hours before due"],
  ["guardianOverdueH", "Tell the guardian after this many hours overdue"],
  ["guardianBlockedH", "Tell the guardian after this many hours marked stuck"],
] as const;

export function LivePolicy() {
  const [versions, setVersions] = useState<ReminderPolicy[]>([]);
  const [draft, setDraft] = useState<ReminderPolicyInput>();
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<ApiProblem>();
  const [policyFile, setPolicyFile] = useState<File>();
  const [fileMessage, setFileMessage] = useState("");
  const refresh = useCallback(async () => {
    setError(undefined);
    try {
      const listed = await api<ReminderPolicy[]>("/api/policies");
      const current = listed[0]!;
      setVersions(listed);
      setDraft({ quietStart: current.quietStart, quietEnd: current.quietEnd, telegramReminders: current.telegramReminders, ladder: current.ladder, baseVersion: current.version });
      setVersion(current.version);
    } catch (e) {
      setError(e instanceof ApiProblem ? e : new ApiProblem("Couldn't load the policy.", 0, "unknown"));
    }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  const publish = useMutation(async (idemKey, input: ReminderPolicyInput) => {
    await api("/api/policies", { method: "POST", idemKey, body: input });
    setFileMessage("");
    await refresh();
  });
  const preview = useMutation(async (_key, file: File) => {
    setFileMessage("");
    if (file.size > 16_384) throw new ApiProblem("The policy file must be smaller than 16 KB.", 400, "file_size");
    const settings = await api<ReminderSettings>("/api/policies/preview", { method: "POST", body: { document: (await file.text()).replace(/^\uFEFF/, "") } });
    setDraft((previous) => previous && ({ ...settings, baseVersion: previous.baseVersion }));
    setFileMessage("Draft loaded. Review the settings before publishing.");
  });
  const [sim, setSim] = useState<PolicySimulation>();
  const [doc, setDoc] = useState<PolicyDraft & { baseVersion: number }>();
  const [docFile, setDocFile] = useState<File>();
  const [docText, setDocText] = useState("");
  const settingsOf = (d: ReminderPolicyInput): ReminderSettings => ({ quietStart: d.quietStart, quietEnd: d.quietEnd, telegramReminders: d.telegramReminders, ladder: d.ladder });
  const simulate = useMutation(async (_key, d: ReminderPolicyInput) => setSim(await api<PolicySimulation>("/api/policies/simulate", { method: "POST", body: { settings: settingsOf(d) } })));
  const readDoc = useMutation(async (_key, source: File | string) => {
    setDoc(undefined);
    if (typeof source === "string") return setDoc(await api("/api/policies/draft", { method: "POST", body: { text: source } }));
    const form = new FormData();
    form.append("file", source);
    setDoc(await api("/api/policies/draft", { method: "POST", body: form }));
  });
  const restore = useMutation(async (idemKey, from: number, baseVersion: number) => {
    await api(`/api/policies/${from}/restore`, { method: "POST", idemKey, body: { baseVersion } });
    await refresh();
  });
  // Any edit after a preview needs a new preview before publishing.
  useEffect(() => { setSim(undefined); }, [draft]);
  const current = versions[0];
  const editing = version === current?.version;
  const shown = editing ? draft : versions.find((policy) => policy.version === version);
  const changed = draft && current && (draft.quietStart !== current.quietStart || draft.quietEnd !== current.quietEnd ||
    draft.telegramReminders !== current.telegramReminders || JSON.stringify(draft.ladder) !== JSON.stringify(current.ladder));
  const valid = draft && draft.quietStart !== draft.quietEnd && draft.ladder.firstNudgeH > draft.ladder.secondNudgeH;
  return (
    <>
      <PageHeader level={2} title="Reminder policy" />
      {error && <ProblemNotice problem={error} onRetry={refresh} />}
      {publish.error && <ProblemNotice problem={publish.error} onRetry={publish.error.status === 409 ? refresh : undefined} />}
      {restore.error && <ProblemNotice problem={restore.error} onRetry={restore.error.status === 409 ? refresh : undefined} />}
      {!error && !shown && <Skeleton />}
      {shown && current && (
        <form className="max-w-3xl overflow-hidden rounded-xl border border-rule bg-white" onSubmit={(event) => {
          event.preventDefault();
          if (draft && valid && changed && editing) void publish.run(draft);
        }}>
          <div className="flex flex-wrap items-end gap-3 border-b border-rule p-5">
            <Field label="Version"><Select value={version} disabled={publish.pending || preview.pending} onChange={(event) => setVersion(Number(event.target.value))}>
              {versions.map((policy) => <option key={policy.version} value={policy.version}>{policy.version ? `Version ${policy.version}` : "School defaults"}</option>)}
            </Select></Field>
            {editing ? <Tag tone="go">Live version</Tag> : <Tag tone="plain">Read only</Tag>}
            {current.createdAt && <span className="text-sm text-ink-2">Live since {new Date(current.createdAt).toLocaleString()}{current.restoredFrom ? `, restored from version ${current.restoredFrom}` : ""}</span>}
            {!editing && shown && "version" in shown && shown.version > 0 && <Button type="button" tone="ghost" loading={restore.pending}
              onClick={() => void restore.run(shown.version, current.version)}>{restore.pending ? "Restoring…" : `Restore version ${shown.version} as a new version`}</Button>}
          </div>
          {editing && <div className="space-y-3 border-b border-rule p-5">
            <h2 className="text-lg font-bold">Draft from a document</h2>
            <p className="text-sm text-ink-2">Upload the school's policy (PDF, Word or text) or paste the reminder section. I suggest settings and quote where each came from; nothing changes until you publish.</p>
            <div className="flex flex-wrap items-end gap-3">
              <Field label="Policy document"><Input type="file" accept=".pdf,.docx,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain" disabled={readDoc.pending} onChange={(event) => { setDocFile(event.target.files?.[0]); setDocText(""); }} /></Field>
              <Button type="button" tone="ghost" loading={readDoc.pending} disabled={!docFile && !docText.trim()} onClick={() => void readDoc.run(docFile ?? docText)}>{readDoc.pending ? "Reading…" : "Suggest settings"}</Button>
            </div>
            {!docFile && <Field label="Or paste the text"><textarea className="w-full rounded-md border-2 border-ink p-2" rows={3} maxLength={60_000} value={docText} onChange={(event) => setDocText(event.target.value)} /></Field>}
            {readDoc.error && <ProblemNotice problem={readDoc.error} compact />}
            {readDoc.error && <p className="text-sm text-ink-2">You can still edit the settings below or load the JSON template.</p>}
            {doc && <div className="space-y-2 rounded-md border border-rule bg-white p-3 text-sm">
              {doc.needsClarification && <p role="alert" className="font-semibold text-pen">The document gives different values for the same setting. Those keep their current value until you choose one below.</p>}
              {doc.items.length === 0 && <p>I found no reminder settings in this document.</p>}
              <ul className="space-y-1">{doc.items.map((x, i) => <li key={i} className={x.status === "conflict" ? "text-pen" : undefined}>
                <strong>{SECTION_LABEL[x.section]}</strong> · {FIELD_LABEL[x.field]}: {typeof x.value === "boolean" ? (x.value ? "on" : "off") : x.field === "quietHours" ? String(x.value).replace("-", " to ") : `${x.value} hours`}{x.status === "conflict" ? " (conflicts)" : ""} <span className="text-ink-2">from “{x.quote}”</span></li>)}</ul>
              {doc.unsupported.length > 0 && <><p className="font-semibold">Not something Hallpass can apply:</p>
                <ul className="list-disc pl-5">{doc.unsupported.map((u, i) => <li key={i}>“{u.quote}”: {u.why}</li>)}</ul></>}
              {doc.items.some((x) => x.status === "found") && <Button type="button" tone="ghost" onClick={() => { setDraft((d) => d && ({ ...doc.candidate, baseVersion: d.baseVersion })); setDoc(undefined); setFileMessage("Suggested settings loaded. Compare them below, then preview delivery."); }}>Use these settings</Button>}
            </div>}
          </div>}
          {editing && <div className="space-y-2 border-b border-rule bg-paper p-5">
            <div className="flex flex-wrap items-end gap-3">
              <Field label="Import policy settings" hint="Start with the JSON template, then check the draft here before publishing.">
                <Input type="file" accept=".json,application/json" disabled={publish.pending || preview.pending} onChange={(event) => { setPolicyFile(event.target.files?.[0]); setFileMessage(""); }} />
              </Field>
              <Button type="button" tone="ghost" loading={preview.pending} disabled={!policyFile || publish.pending} onClick={() => { if (policyFile) void preview.run(policyFile); }}>{preview.pending ? "Reading…" : "Load draft"}</Button>
              <a className="inline-flex items-center text-sm font-semibold underline" download="hallpass-policy.json"
                href={`data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify({
                  quietStart: current.quietStart, quietEnd: current.quietEnd, telegramReminders: current.telegramReminders, ladder: current.ladder,
                }, null, 2))}`}>Download template</a>
            </div>
            {preview.error && <ProblemNotice problem={preview.error} compact />}
            {fileMessage && <p role="status" className="text-sm font-semibold text-go">{fileMessage}</p>}
          </div>}
          <fieldset disabled={!editing || publish.pending || preview.pending} className="space-y-6 p-5">
            <section>
              <h2 className="mb-1 text-lg font-bold">Quiet hours</h2>
              <p className="mb-3 text-sm text-ink-2">Reminders wait until quiet hours end in the school's time zone.</p>
              <div className="grid max-w-sm grid-cols-2 gap-3">
                <Field label="Start"><Input type="time" required value={shown.quietStart} onChange={(event) => setDraft((d) => d && ({ ...d, quietStart: event.target.value }))} /></Field>
                <Field label="End"><Input type="time" required value={shown.quietEnd} onChange={(event) => setDraft((d) => d && ({ ...d, quietEnd: event.target.value }))} /></Field>
              </div>
            </section>
            <section>
              <h2 className="mb-3 text-lg font-bold">Reminder timing</h2>
              <label className="mb-3 flex items-center gap-2"><input className="size-4 accent-ink" type="checkbox" checked={shown.telegramReminders} onChange={(event) => setDraft((d) => d && ({ ...d, telegramReminders: event.target.checked }))} />Queue new Telegram reminders</label>
              <div className="grid gap-3 sm:grid-cols-2">
                {hourFields.map(([key, label]) => <Field key={key} label={label}>
                  <Input type="number" value={shown.ladder[key] || ""} min={1} max={720} required onChange={(event) => setDraft((d) => d && ({ ...d, ladder: { ...d.ladder, [key]: Number(event.target.value) } }))} />
                </Field>)}
              </div>
              <label className="mt-3 flex items-center gap-2"><input className="size-4 accent-ink" type="checkbox" checked={shown.ladder.guardian} onChange={(event) => setDraft((d) => d && ({ ...d, ladder: { ...d.ladder, guardian: event.target.checked } }))} />Send escalations to opted-in guardians</label>
            </section>
            <section>
              <h2 className="mb-3 text-lg font-bold">Approvals</h2>
              <label className="flex items-center gap-2"><input className="size-4 accent-ink" type="checkbox" checked={shown.ladder.guardianApproval !== false} onChange={(event) => setDraft((d) => d && ({ ...d, ladder: { ...d.ladder, guardianApproval: event.target.checked } }))} />A teacher approves each message to a family before it goes</label>
            </section>
          </fieldset>
          {editing && draft && changed && <Compare from={current} to={draft} />}
          {editing && sim && <Preview sim={sim} />}
          {editing && <div className="flex flex-wrap items-center gap-3 border-t border-rule p-5">
            <Button type="button" tone="ghost" loading={simulate.pending} disabled={!valid || !changed} onClick={() => draft && void simulate.run(draft)}>{simulate.pending ? "Previewing…" : "Preview delivery"}</Button>
            <Button loading={publish.pending} disabled={!valid || !changed || !sim || preview.pending}>{publish.pending ? "Publishing…" : "Publish policy"}</Button>
            {changed && valid && !sim && <p className="text-sm text-ink-2">Preview delivery to see the effect before publishing.</p>}
            {simulate.error && <ProblemNotice problem={simulate.error} compact />}
            {!valid && <p className="text-sm text-pen">Choose different quiet-hour times and schedule the first reminder before the second.</p>}
          </div>}
        </form>
      )}
    </>
  );
}

const FIELD_LABEL = {
  quietHours: "quiet hours", firstNudgeH: "first student reminder before due", secondNudgeH: "second student reminder before due",
  guardianOverdueH: "family told after overdue", guardianBlockedH: "family told after stuck", guardian: "family escalations",
  guardianApproval: "teacher approves family messages", telegramReminders: "Telegram reminders",
} as const;
const SECTION_LABEL = { quiet_hours: "Quiet hours", escalation: "Escalation", channels: "Channels", approvals: "Approvals" } as const;
const OUTCOME: Record<string, string> = {
  queued: "goes out now", held_quiet: "waits for quiet hours to end", waiting_approval: "waits for a teacher to approve",
  no_destination: "not sent: nobody to send it to", not_sent: "nothing sent", reminders_off: "nothing sent: reminders are off",
};
const WHO = { student: "Student", teacher: "Teacher", guardian: "Family" } as const;
const CASE: Record<string, string> = {
  quiet_hours: "A reminder that falls in quiet hours", blocked: "A learner marked stuck", submitted: "A learner who handed in", guardian_opted_out: "Overdue work, family never opted in",
};

/** Current against draft, by section; changed rows stand out. */
function Compare({ from, to }: { from: ReminderSettings; to: ReminderSettings }) {
  const yes = (b?: boolean) => (b === false ? "Off" : "On");
  const rows: [string, string, string, string][] = [
    ["Quiet hours", "Start and end", `${from.quietStart} to ${from.quietEnd}`, `${to.quietStart} to ${to.quietEnd}`],
    ["Escalation", "Student reminders, hours before due", `${from.ladder.firstNudgeH} and ${from.ladder.secondNudgeH}`, `${to.ladder.firstNudgeH} and ${to.ladder.secondNudgeH}`],
    ["Escalation", "Family told after (overdue / stuck), hours", `${from.ladder.guardianOverdueH} / ${from.ladder.guardianBlockedH}`, `${to.ladder.guardianOverdueH} / ${to.ladder.guardianBlockedH}`],
    ["Channels", "Telegram reminders / family escalations", `${yes(from.telegramReminders)} / ${yes(from.ladder.guardian)}`, `${yes(to.telegramReminders)} / ${yes(to.ladder.guardian)}`],
    ["Approvals", "Teacher approves family messages", yes(from.ladder.guardianApproval), yes(to.ladder.guardianApproval)],
  ];
  return (
    <div className="overflow-x-auto border-t border-rule p-5">
      <h2 className="mb-2 text-lg font-bold">What changes</h2>
      <table className="w-full text-left text-sm"><thead><tr className="text-ink-2"><th className="py-1 pr-3">Section</th><th className="pr-3">Setting</th><th className="pr-3">Live</th><th>Draft</th></tr></thead>
        <tbody>{rows.map(([sec, label, a, b]) => <tr key={label} className={a !== b ? "bg-bus-soft font-semibold" : undefined}><td className="py-1 pr-3">{sec}</td><td className="pr-3">{label}</td><td className="pr-3">{a}</td><td>{b}</td></tr>)}</tbody></table>
    </div>
  );
}

/** Made-up learners under the draft, and whom publishing reaches. Marked as a preview; nothing is sent. */
function Preview({ sim }: { sim: PolicySimulation }) {
  const i = sim.impact;
  return (
    <div className="space-y-3 border-t border-rule bg-paper p-5" aria-live="polite">
      <h2 className="text-lg font-bold">Delivery preview <Tag tone="plain">Preview, nothing is sent</Tag></h2>
      <ul className="space-y-2 text-sm">{sim.cases.map((c) => <li key={c.key}>
        <p className="font-semibold">{CASE[c.key]} <span className="font-normal text-ink-2">at {c.at} ({sim.timezone})</span></p>
        <ul className="pl-4">{c.steps.map((st, k) => <li key={k}>{st.audience ? WHO[st.audience] : "No message"}: {OUTCOME[st.outcome]}{st.sendsAt && st.outcome === "held_quiet" ? `, sends ${st.sendsAt}` : ""}</li>)}</ul>
      </li>)}</ul>
      <div className="rounded-md border-2 border-ink bg-white p-3 text-sm">
        <p className="font-semibold">If you publish</p>
        <p>It applies from the next reminder run, by {i.effectiveBy}. It covers {i.students} {i.students === 1 ? "student" : "students"} with {i.openWork} open {i.openWork === 1 ? "task" : "tasks"}, and {i.guardiansOptedIn} {i.guardiansOptedIn === 1 ? "family" : "families"} opted in to messages.</p>
        <p>{i.queuedReminders} {i.queuedReminders === 1 ? "reminder is" : "reminders are"} already queued. They keep their send time and are checked again just before sending.</p>
      </div>
    </div>
  );
}
