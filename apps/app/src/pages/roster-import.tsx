import { useState } from "react";
import type { Grade, RosterCommitReq, RosterCommitRes, RosterFilePreview } from "../../worker/api/types";
import { ApiProblem, api, useMutation } from "../lib/api";
import { actions, useStore } from "../lib/store";
import { Button, Empty, Field, Input, LinkButton, PageHeader, ProblemNotice, Select } from "../ui/kit";

type Decision = RosterCommitReq["rows"][number]["decision"];

export function AddClass() {
  const [expanded, setExpanded] = useState(false);
  const [grade, setGrade] = useState("");
  const [name, setName] = useState("");
  const create = useMutation(async (idemKey, gradeName: string, className: string) => {
    const grades = await api<Grade[]>("/api/grades");
    const selected = grades.find((item) => item.name.toLowerCase() === gradeName.toLowerCase()) ??
      await api<Grade>("/api/grades", { method: "POST", idemKey: `${idemKey}.grade`, body: { name: gradeName } });
    await api("/api/classes", { method: "POST", idemKey, body: { gradeId: selected.id, name: className } });
    setGrade("");
    setName("");
    setExpanded(false);
    void actions.load();
  });
  return (
    <section className="mb-4">
      <Button tone="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Close class form" : "Add class"}</Button>
      {expanded && <form className="mt-3 flex flex-wrap items-end gap-3 rounded-xl border border-rule bg-white p-4" onSubmit={(event) => {
        event.preventDefault();
        if (grade.trim() && name.trim()) void create.run(grade.trim(), name.trim());
      }}>
        <Field label="Grade"><Input value={grade} onChange={(event) => setGrade(event.target.value)} placeholder="Grade 7" maxLength={60} required /></Field>
        <Field label="Class name"><Input value={name} onChange={(event) => setName(event.target.value)} placeholder="7-B" maxLength={30} required /></Field>
        <Button disabled={create.pending}>{create.pending ? "Adding…" : "Create class"}</Button>
        {create.error && <div className="w-full"><ProblemNotice problem={create.error} /></div>}
      </form>}
    </section>
  );
}

export function LiveRoster() {
  const { classes } = useStore();
  const [classId, selectClass] = useState(classes[0]?.id ?? "");
  const [file, setFile] = useState<File>();
  const [preview, setPreview] = useState<RosterFilePreview>();
  const [decisions, setDecisions] = useState<(Decision | null)[]>([]);
  const [receipt, setReceipt] = useState<RosterCommitRes>();

  const read = useMutation(async (_key, id: string, csv: File) => {
    setReceipt(undefined);
    setPreview(undefined);
    if (csv.size > 180_000) throw new ApiProblem("The CSV must be smaller than 180 KB.", 400, "file_size");
    const value = await api<RosterFilePreview>(`/api/classes/${id}/roster/file`, { method: "POST", body: { csv: await csv.text() } });
    setPreview(value);
    setDecisions(value.rows.map((row) => row.match === "exact" ? "skip" : row.match === "none" ? "new" : null));
  });
  const save = useMutation(async (idemKey, id: string, rows: RosterCommitReq["rows"]) => {
    const value = await api<RosterCommitRes>(`/api/classes/${id}/roster/commit`, { method: "POST", idemKey, body: { rows } });
    setReceipt(value);
    void actions.load();
  });
  const waiting = decisions.filter((decision) => decision === null).length;
  const problem = save.error ?? read.error;
  const busy = read.pending || save.pending;

  return (
    <>
      <PageHeader level={2} title="Roster import"><LinkButton to="/admin/people" tone="ghost">Classes and invites</LinkButton></PageHeader>
      {classes.length === 0 ? <Empty title="Add a class first">A roster is imported into one class at a time.</Empty> : (
        <form className="mb-6 flex flex-wrap items-end gap-3 rounded-xl border border-rule bg-white p-4" onSubmit={(event) => {
          event.preventDefault();
          if (file) void read.run(classId, file);
        }}>
          <Field label="Class"><Select disabled={busy} value={classId} onChange={(event) => { selectClass(event.target.value); setPreview(undefined); setReceipt(undefined); }}>
            {classes.map((cls) => <option key={cls.id} value={cls.id}>{cls.name}</option>)}
          </Select></Field>
          <Field label="Roster CSV" hint="Include Student name and Class. Guardian name and Indian mobile are optional.">
            <Input type="file" accept=".csv,text/csv" disabled={busy} onChange={(event) => { setFile(event.target.files?.[0]); setPreview(undefined); setReceipt(undefined); }} />
          </Field>
          <Button disabled={!classId || !file || busy}>{read.pending ? "Checking…" : "Check roster"}</Button>
          <a className="inline-flex items-center text-sm font-semibold underline" download="hallpass-roster.csv"
            href="data:text/csv;charset=utf-8,Student%20name%2CClass%2CGuardian%20name%2CGuardian%20phone%0A">Download template</a>
        </form>
      )}
      {problem && <ProblemNotice problem={problem} />}
      {receipt ? (
        <section className="rounded-xl border border-rule bg-white p-5" aria-live="polite">
          <h2 className="text-xl font-bold">Roster imported</h2>
          <p className="mt-1">{receipt.created} added, {receipt.merged} merged, {receipt.skipped} skipped.</p>
          <p className="mt-2 flex flex-wrap gap-4"><LinkButton to="/admin/people" tone="ghost">Manage invites</LinkButton><LinkButton to={`/admin/operations/audit/${receipt.correlationId}`} tone="ghost">See import in audit</LinkButton></p>
        </section>
      ) : preview?.issues.length ? (
        <section className="rounded-xl border border-pen bg-pen-soft p-5" role="alert">
          <h2 className="font-bold">Fix the file and upload it again</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5">{preview.issues.map((issue, i) => <li key={i}>{issue.question}</li>)}</ul>
        </section>
      ) : preview?.rows.length ? (
        <section className="overflow-hidden rounded-xl border border-rule bg-white">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule p-4">
            <div><h2 className="text-lg font-bold">Review students</h2><p className="text-sm text-ink-2">{waiting ? `${waiting} possible matches need a decision.` : "Your roster is ready to import."}</p></div>
            <Button disabled={busy || waiting > 0} onClick={() => {
              const rows: RosterCommitReq["rows"] = preview.rows.map(({ name, guardianName, guardianPhone }, i) =>
                ({ name, guardianName, guardianPhone, decision: decisions[i] ?? "skip" }));
              void save.run(classId, rows);
            }}>{save.pending ? "Importing…" : "Import roster"}</Button>
          </div>
          <ul className="divide-y divide-rule">
            {preview.rows.map((row, i) => {
              const candidates = row.candidates ?? (row.candidate ? [row.candidate] : []);
              const chosen = decisions[i];
              return (
              <li key={i} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                <div><p className="font-semibold">{row.name}</p>{row.match === "exact" && <p className="text-sm text-ink-2">Already on the roster</p>}</div>
                <Select aria-label={`Import decision for ${row.name}`} disabled={busy} value={typeof chosen === "object" && chosen ? `merge:${chosen.mergeInto}` : chosen ?? ""} onChange={(event) => {
                  const value = event.target.value;
                  const decision = value.startsWith("merge:") ? { mergeInto: value.slice("merge:".length) } : value === "skip" || value === "new" ? value : null;
                  setDecisions((current) => current.map((old, j) => i === j ? decision : old));
                }}>
                  <option value="" disabled>Choose an action</option>
                  {row.match !== "exact" && <option value="new">Add as new</option>}
                  {candidates.map((candidate) => <option key={candidate.id} value={`merge:${candidate.id}`}>Merge into {candidate.name}</option>)}
                  <option value="skip">Skip this row</option>
                </Select>
              </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </>
  );
}
