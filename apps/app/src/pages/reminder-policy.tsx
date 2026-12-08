import { useCallback, useEffect, useState } from "react";
import type { ReminderPolicy, ReminderPolicyInput, ReminderSettings } from "../../worker/api/types";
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
          </div>
          {editing && <div className="space-y-2 border-b border-rule bg-paper p-5">
            <div className="flex flex-wrap items-end gap-3">
              <Field label="Import policy settings" hint="Start with the JSON template, then check the draft here before publishing.">
                <Input type="file" accept=".json,application/json" disabled={publish.pending || preview.pending} onChange={(event) => { setPolicyFile(event.target.files?.[0]); setFileMessage(""); }} />
              </Field>
              <Button type="button" tone="ghost" disabled={!policyFile || preview.pending || publish.pending} onClick={() => { if (policyFile) void preview.run(policyFile); }}>{preview.pending ? "Reading…" : "Load draft"}</Button>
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
          </fieldset>
          {editing && <div className="flex flex-wrap items-center gap-3 border-t border-rule p-5">
            <Button disabled={!valid || !changed || publish.pending || preview.pending}>{publish.pending ? "Publishing…" : "Publish policy"}</Button>
            {!valid && <p className="text-sm text-pen">Choose different quiet-hour times and schedule the first reminder before the second.</p>}
          </div>}
        </form>
      )}
    </>
  );
}
