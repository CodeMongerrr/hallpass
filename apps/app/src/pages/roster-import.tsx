import { useState } from "react";
import type { Grade, RosterCommitReq, RosterCommitRes, RosterFilePreview, RosterColumn, RosterReviewRow, RosterTable } from "../../worker/api/types";
import { api, useMutation } from "../lib/api";
import { readRosterSource, rosterFormats } from "../lib/roster-intake";
import { actions, useStore } from "../lib/store";
import { Button, Empty, Field, Input, LinkButton, PageHeader, ProblemNotice, Select, Textarea } from "../ui/kit";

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

const columns = [
  ["name", "Student name"], ["className", "Class"], ["guardianName", "Guardian name"], ["guardianPhone", "Guardian mobile"],
] as const;
type Mapping = Record<RosterColumn, number>;
type Edit = Partial<RosterReviewRow> & { skip?: boolean };
const detect = (table: RosterTable): Mapping => ({
  name: table.guesses.indexOf("name"), className: table.guesses.indexOf("className"),
  guardianName: table.guesses.indexOf("guardianName"), guardianPhone: table.guesses.indexOf("guardianPhone"),
});
const pageSize = 20;

export function LiveRoster() {
  const { classes } = useStore();
  const [selectedClass, selectClass] = useState("");
  const classId = classes.find((cls) => cls.id === selectedClass)?.id ?? classes[0]?.id ?? "";
  const [sourceType, chooseSource] = useState<"file" | "paste">("file");
  const [file, setFile] = useState<File>();
  const [pasted, setPasted] = useState("");
  const [progress, setProgress] = useState("");
  const [tables, setTables] = useState<RosterTable[]>([]);
  const [tableIndex, chooseTable] = useState(0);
  const [mapping, setMapping] = useState<Mapping>();
  const [edits, setEdits] = useState<Record<number, Edit>>({});
  const [page, setPage] = useState(0);
  const [checkedScan, setCheckedScan] = useState(false);
  const [preview, setPreview] = useState<RosterFilePreview>();
  const [checkedRows, setCheckedRows] = useState<number[]>([]);
  const [decisions, setDecisions] = useState<(Decision | null)[]>([]);
  const [receipt, setReceipt] = useState<RosterCommitRes>();

  const table = tables[tableIndex];
  const className = classes.find((row) => row.id === classId)?.name;
  const selectTable = (index: number, choices = tables) => {
    chooseTable(index); setMapping(choices[index] ? detect(choices[index]) : undefined); setEdits({});
    setCheckedScan(false); setPage(0); setPreview(undefined); setDecisions([]);
  };
  const clearRows = () => { setTables([]); selectTable(0, []); setReceipt(undefined); };

  const read = useMutation(async (_key, id: string, source: File | string) => {
    clearRows();
    compare.reset();
    save.reset();
    setProgress("Reading roster…");
    const value = await readRosterSource(id, source, setProgress);
    setTables(value);
    selectTable(0, value);
  });
  const compare = useMutation(async (_key, id: string, rows: RosterReviewRow[], indexes: number[]) => {
    const value = await api<RosterFilePreview>(`/api/classes/${id}/roster/review`, { method: "POST", body: { rows } });
    setCheckedRows(indexes);
    setPreview(value);
    setDecisions(value.rows.map((row) => row.match === "exact" ? "skip" : row.match === "none" ? "new" : null));
    if (value.issues.length) setPage(Math.floor((indexes[value.issues[0]!.line - 1] ?? 0) / pageSize));
  });
  const save = useMutation(async (idemKey, id: string, rows: RosterCommitReq["rows"]) => {
    setReceipt(await api<RosterCommitRes>(`/api/classes/${id}/roster/commit`, { method: "POST", idemKey, body: { rows } }));
    void actions.load();
  });
  const reset = () => { clearRows(); read.reset(); compare.reset(); save.reset(); };
  const busy = read.pending || compare.pending || save.pending;
  const error = read.error ?? compare.error ?? save.error;
  const rows = table && mapping ? table.rows.map((entry, index) => {
    const edit = edits[index];
    const value = Object.fromEntries(columns.map(([field]) => [field, edit?.[field] ?? entry.cells[mapping[field]] ?? ""])) as RosterReviewRow;
    return { ...entry, index, value, skip: edit?.skip === true };
  }) : [];
  const activeRows = rows.filter((row) => !row.skip);
  const assigned = mapping ? Object.values(mapping).filter((value) => value >= 0) : [];
  const distinct = new Set(assigned).size === assigned.length;
  const waiting = decisions.filter((decision) => decision === null).length;
  const issues = new Map<number, string[]>();
  for (const issue of preview?.issues ?? []) {
    const index = checkedRows[issue.line - 1];
    if (index !== undefined && !edits[index]?.skip) issues.set(index, [...(issues.get(index) ?? []), issue.question]);
  }
  const correct = (index: number, edit: Edit) => {
    setEdits((current) => ({ ...current, [index]: { ...current[index], ...edit } }));
  };

  return (
    <>
      <PageHeader level={2} title="Roster import"><LinkButton to="/admin/people" tone="ghost">Classes and invites</LinkButton></PageHeader>
      {classes.length === 0 ? <Empty title="Add a class first">A roster is imported into one class at a time.</Empty> : (
        <form className="mb-6 space-y-3 rounded-xl border border-rule bg-white p-4" onSubmit={(event) => {
          event.preventDefault();
          const input = sourceType === "file" ? file : pasted;
          if (input) void read.run(classId, input);
        }}>
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Class"><Select disabled={busy} value={classId} onChange={(event) => { selectClass(event.target.value); reset(); }}>
              {classes.map((cls) => <option key={cls.id} value={cls.id}>{cls.name}</option>)}
            </Select></Field>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Roster source">
              <Button type="button" tone={sourceType === "file" ? "ink" : "ghost"} disabled={busy} aria-pressed={sourceType === "file"} onClick={() => { if (sourceType !== "file") { chooseSource("file"); setFile(undefined); reset(); } }}>Upload file</Button>
              <Button type="button" tone={sourceType === "paste" ? "ink" : "ghost"} disabled={busy} aria-pressed={sourceType === "paste"} onClick={() => { if (sourceType !== "paste") { chooseSource("paste"); reset(); } }}>Paste a table</Button>
            </div>
          </div>
          {sourceType === "file"
            ? <Field label="Roster file" hint="Excel, ODS, Word tables, CSV, TSV, PDF, or a JPG, PNG or WebP photo. Up to 4 MB and eight PDF pages.">
                <Input className="w-full min-w-0" type="file" accept={rosterFormats} disabled={busy} onChange={(event) => { setFile(event.target.files?.[0]); reset(); }} />
              </Field>
            : <Field label="Paste roster" hint="Copy cells from your spreadsheet along with the column names.">
                <Textarea rows={5} maxLength={180_000} disabled={busy} value={pasted} onChange={(event) => { setPasted(event.target.value); reset(); }} />
              </Field>}
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={!classId || busy || (sourceType === "file" ? !file : !pasted.trim())}>{read.pending ? progress : "Read roster"}</Button>
            <a className="inline-flex items-center text-sm font-semibold underline" download="hallpass-roster.csv"
              href="data:text/csv;charset=utf-8,Student%20name%2CClass%2CGuardian%20name%2CGuardian%20phone%0A">Download CSV template</a>
          </div>
        </form>
      )}
      {error && <ProblemNotice problem={error} />}
      {receipt ? (
        <section className="rounded-xl border border-rule bg-white p-5" aria-live="polite">
          <h2 className="text-xl font-bold">Roster imported</h2>
          <p className="mt-1">{receipt.created} added, {receipt.merged} merged, {receipt.skipped} skipped.</p>
          <p className="mt-2 flex flex-wrap gap-4"><LinkButton to="/admin/people" tone="ghost">Manage invites</LinkButton><LinkButton to={`/admin/operations/audit/${encodeURIComponent(receipt.correlationId)}`} tone="ghost">View import activity</LinkButton></p>
        </section>
      ) : preview?.rows.length ? (
        <section className="overflow-hidden rounded-xl border border-rule bg-white">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule p-4">
            <div><h2 className="text-lg font-bold">Review matches</h2><p className="text-sm text-ink-2">{waiting ? `${waiting} possible matches need a decision.` : `Ready to import to ${className}.`}</p></div>
            <div className="flex flex-wrap gap-2">
              <Button tone="ghost" disabled={busy} onClick={() => setPreview(undefined)}>Back to rows</Button>
              <Button disabled={busy || waiting > 0} onClick={() => {
                const ready: RosterCommitReq["rows"] = preview.rows.map(({ name, guardianName, guardianPhone }, i) => ({ name, guardianName, guardianPhone, decision: decisions[i] ?? "skip" }));
                void save.run(classId, ready);
              }}>{save.pending ? "Importing…" : "Import roster"}</Button>
            </div>
          </div>
          <ul className="divide-y divide-rule">
            {preview.rows.map((row, i) => {
              const candidates = row.candidates ?? (row.candidate ? [row.candidate] : []);
              const chosen = decisions[i];
              return <li key={i} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                <div><p className="font-semibold">{row.name}</p><p className="text-sm text-ink-2">{activeRows[i]?.source}{row.match === "exact" && " · Already on the roster"}</p></div>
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
              </li>;
            })}
          </ul>
        </section>
      ) : table && mapping ? (
        <section className="overflow-hidden rounded-xl border border-rule bg-white">
          <div className="space-y-3 border-b border-rule p-4">
            <h2 className="text-lg font-bold">Check the rows</h2>
            {tables.length > 1 && <Field label="Table to import"><Select value={tableIndex} disabled={busy} onChange={(event) => selectTable(Number(event.target.value))}>
              {tables.map((item, i) => <option key={i} value={i}>{item.label}</option>)}
            </Select></Field>}
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {columns.map(([field, label]) => <Field key={field} label={`${label} column`}>
                <Select value={mapping[field]} disabled={busy} onChange={(event) => { setMapping({ ...mapping, [field]: Number(event.target.value) }); setEdits({}); setPreview(undefined); setCheckedScan(false); }}>
                  <option value={-1}>{field === "name" ? "Choose a column" : field === "className" ? `Use ${className}` : "Leave blank"}</option>
                  {table.columns.map((heading, i) => <option key={i} value={i}>{heading}</option>)}
                </Select>
              </Field>)}
            </div>
            {!distinct && <p className="text-sm text-pen" role="alert">Use a different column for each field.</p>}
            {issues.size > 0 && <p className="text-sm text-pen" role="alert">Fix or skip the highlighted rows before checking matches again.</p>}
            {table.fromImage && <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5 size-4 accent-ink" disabled={busy} checked={checkedScan} onChange={(event) => setCheckedScan(event.target.checked)} />
              <span>I’ve compared the detected rows with the original.</span>
            </label>}
          </div>
          <ul className="divide-y divide-rule">
            {rows.slice(page * pageSize, (page + 1) * pageSize).map((row) => (
              <li key={row.index} className={`space-y-2 px-4 py-3 ${issues.has(row.index) ? "bg-pen-soft" : ""}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-semibold">{row.source}{row.unclear && <span className="ml-2 text-sm font-normal text-pen">Check original</span>}</p>
                  <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="size-4 accent-ink" checked={row.skip} disabled={busy} onChange={(event) => correct(row.index, { skip: event.target.checked })} />Skip row</label>
                </div>
                {issues.has(row.index) && !row.skip && <p className="text-sm text-pen">{issues.get(row.index)!.join(" ")}</p>}
                <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
                  {columns.map(([field, label]) => <Field key={field} label={label}>
                    <Input aria-label={`${label} for ${row.source}`} value={row.value[field] ?? ""} maxLength={240} disabled={busy || row.skip}
                      placeholder={field === "className" ? className : undefined} onChange={(event) => correct(row.index, { [field]: event.target.value })} />
                  </Field>)}
                </div>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-rule p-4">
            <p className="text-sm text-ink-2">{activeRows.length} of {rows.length} selected.</p>
            {rows.length > pageSize && <div className="flex items-center gap-2">
              <Button tone="ghost" disabled={page === 0 || busy} onClick={() => setPage(page - 1)}>Previous rows</Button>
              <span className="text-sm tabular-nums">{page + 1} / {Math.ceil(rows.length / pageSize)}</span>
              <Button tone="ghost" disabled={(page + 1) * pageSize >= rows.length || busy} onClick={() => setPage(page + 1)}>Next rows</Button>
            </div>}
            <Button disabled={busy || !distinct || mapping.name < 0 || activeRows.length === 0 || (table.fromImage && !checkedScan)}
              onClick={() => void compare.run(classId, activeRows.map((row) => row.value), activeRows.map((row) => row.index))}>{compare.pending ? "Checking…" : "Check for matches"}</Button>
          </div>
        </section>
      ) : null}
    </>
  );
}
