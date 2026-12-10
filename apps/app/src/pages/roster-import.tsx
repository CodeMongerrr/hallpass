import { useState } from "react";
import type { Grade, RosterCommitReq, RosterCommitRes, RosterFilePreview, RosterColumn, RosterReviewRow, RosterSchoolCommitRes, RosterSchoolReview, RosterSchoolRow, RosterTable } from "../../worker/api/types";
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
        <Button loading={create.pending}>{create.pending ? "Adding…" : "Create class"}</Button>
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
  const [multi, setMulti] = useState<RosterSchoolReview>();

  const table = tables[tableIndex];
  const className = classes.find((row) => row.id === classId)?.name;
  const selectTable = (index: number, choices = tables) => {
    chooseTable(index); setMapping(choices[index] ? detect(choices[index]) : undefined); setEdits({});
    setCheckedScan(false); setPage(0); setPreview(undefined); setDecisions([]);
  };
  const clearRows = () => { setTables([]); selectTable(0, []); setReceipt(undefined); setMulti(undefined); };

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
  // Every sheet (or a class column) at once: each row goes to the class it names, or the sheet's name.
  const compareAll = useMutation(async () => {
    const all: RosterSchoolRow[] = tables.flatMap((tb, ti) => {
      const map = ti === tableIndex && mapping ? mapping : detect(tb);
      if (map.name < 0) return [];
      return tb.rows.flatMap((entry, ri) => {
        const edit = ti === tableIndex ? edits[ri] : undefined;
        if (edit?.skip) return [];
        const cell = (f: RosterColumn) => edit?.[f] ?? entry.cells[map[f]] ?? "";
        return [{ name: cell("name"), className: cell("className") || tb.label, guardianName: cell("guardianName") || undefined, guardianPhone: cell("guardianPhone") || undefined,
          source: { table: tb.label, row: ri + 1, ...(entry.unclear ? { unclear: true } : {}) } }];
      });
    }).filter((r) => r.name.trim());
    setMulti(await api<RosterSchoolReview>("/api/roster/review", { method: "POST", body: { rows: all } }));
  });
  const reset = () => { clearRows(); read.reset(); compare.reset(); save.reset(); compareAll.reset(); };
  const busy = read.pending || compare.pending || save.pending || compareAll.pending;
  const error = read.error ?? compare.error ?? save.error ?? compareAll.error;
  const multiClass = tables.length > 1 || (mapping?.className ?? -1) >= 0;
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
            <Button loading={read.pending} disabled={!classId || busy || (sourceType === "file" ? !file : !pasted.trim())}>{read.pending ? progress : "Read roster"}</Button>
            <a className="inline-flex items-center text-sm font-semibold underline" download="hallpass-roster.csv"
              href="data:text/csv;charset=utf-8,Student%20name%2CClass%2CGuardian%20name%2CGuardian%20phone%0A">Download CSV template</a>
          </div>
        </form>
      )}
      {error && <ProblemNotice problem={error} />}
      {multi ? <MultiReview review={multi} onBack={() => setMulti(undefined)} /> : receipt ? (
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
              <Button loading={save.pending} disabled={busy || waiting > 0} onClick={() => {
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
            <Button loading={compare.pending} disabled={busy || !distinct || mapping.name < 0 || activeRows.length === 0 || (table.fromImage && !checkedScan)}
              onClick={() => void compare.run(classId, activeRows.map((row) => row.value), activeRows.map((row) => row.index))}>{compare.pending ? "Checking…" : `Update ${className ?? "one class"}`}</Button>
            {multiClass && <Button tone="ghost" loading={compareAll.pending} disabled={busy || !distinct || (table.fromImage && !checkedScan)} onClick={() => void compareAll.run()}>{compareAll.pending ? "Checking…" : "Review multiple classes"}</Button>}
          </div>
        </section>
      ) : null}
    </>
  );
}

const GROUPS = [["decide", "Needs a decision"], ["possible", "Possible matches"], ["new", "New students"], ["existing", "Existing records"]] as const;
const where = (src?: RosterSchoolRow["source"]) => src ? `${src.table}, row ${src.row}` : "";

/** Several classes at once: what will change per class, decisions where a person must choose, then one receipt per class. */
function MultiReview({ review, onBack }: { review: RosterSchoolReview; onBack: () => void }) {
  const first = (g: string) => g === "existing" ? "skip" : g === "new" ? "new" : null;
  const [decisions, setDecisions] = useState<Record<string, Decision | null>>(() =>
    Object.fromEntries(review.classes.flatMap((c) => c.rows.map((r, i) => [`${c.classId}:${i}`, first(r.group)]))));
  const [filter, setFilter] = useState<"all" | "open">("all");
  const [done, setDone] = useState<RosterSchoolCommitRes>();
  const save = useMutation(async (idemKey) => {
    const classes = review.classes.filter((c) => !c.issues.length).map((c) => ({ classId: c.classId, rows: c.rows.map(({ name, guardianName, guardianPhone }, i) => ({ name, guardianName, guardianPhone, decision: decisions[`${c.classId}:${i}`] ?? "skip" })) }));
    setDone(await api<RosterSchoolCommitRes>("/api/roster/commit", { method: "POST", idemKey, body: { classes } }));
    void actions.load();
  });
  const open = Object.values(decisions).filter((d) => d === null).length;
  const s = review.summary;
  // A private list of what is still unresolved, built in the browser; nothing is uploaded.
  const unresolved = [["Class", "Student", "Source", "Why"], ...review.unmatched.flatMap((u) => (u.rows.length ? u.rows : [undefined]).map((src) => [u.className, "", where(src), "No class with this name you can import to"])),
    ...review.classes.flatMap((c) => [...c.issues.map((x) => [c.className, "", where(x.source), x.question]),
      ...c.rows.flatMap((r, i) => decisions[`${c.classId}:${i}`] === null ? [[c.className, r.name, where(r.source), r.group === "decide" ? "Needs a decision" : "Possible match"]] : [])])];
  const csv = unresolved.map((row) => row.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");

  if (done) return (
    <section className="rounded-xl border border-rule bg-white p-5" aria-live="polite">
      <h2 className="text-xl font-bold">Roster imported</h2>
      <ul className="mt-2 space-y-1">{done.classes.map((c) => <li key={c.classId}>{c.ok
        ? <><strong>{c.className}</strong>: {c.created} added, {c.merged} merged, {c.skipped} skipped{c.blocked ? `, ${c.blocked} already in another class (move them from People)` : ""}.</>
        : <span className="text-pen"><strong>{c.className ?? "A class"}</strong>: not imported. {c.error}</span>}</li>)}</ul>
      <p className="mt-3 flex flex-wrap gap-4"><LinkButton to="/admin/people" tone="ghost">Manage invites</LinkButton><LinkButton to={`/admin/operations/audit/${encodeURIComponent(done.correlationId)}`} tone="ghost">View import activity</LinkButton></p>
    </section>
  );
  return (
    <section className="overflow-hidden rounded-xl border border-rule bg-white">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule p-4">
        <div><h2 className="text-lg font-bold">Review classes</h2>
          <p className="text-sm text-ink-2">{s.new} new, {s.existing} already here, {s.possible} possible matches, {s.decide} {s.decide === 1 ? "needs" : "need"} a decision{s.unmatchedClasses ? `, ${s.unmatchedClasses} unmatched ${s.unmatchedClasses === 1 ? "class" : "classes"}` : ""}. Nobody is removed or moved by an import.</p></div>
        <div className="flex flex-wrap gap-2">
          <Button tone="ghost" onClick={onBack}>Back to rows</Button>
          <Button tone="ghost" aria-pressed={filter === "open"} onClick={() => setFilter(filter === "open" ? "all" : "open")}>{filter === "open" ? "Show all rows" : "Show unresolved only"}</Button>
          {unresolved.length > 1 && <a className="inline-flex items-center text-sm font-semibold underline" download="unresolved-rows.csv" href={`data:text/csv;charset=utf-8,${encodeURIComponent(csv)}`}>Download unresolved rows</a>}
          <Button loading={save.pending} disabled={open > 0 || !review.classes.some((c) => !c.issues.length)} onClick={() => void save.run()}>{save.pending ? "Importing…" : open ? `Decide ${open} more` : "Import classes"}</Button>
        </div>
      </div>
      {save.error && <div className="p-4"><ProblemNotice problem={save.error} /></div>}
      {review.unmatched.length > 0 && <div role="alert" className="border-b border-rule bg-pen-soft p-4 text-sm">
        <p className="font-semibold">These class names don't match a class you can import to. Rename the sheet or column value, or add the class, then read the roster again:</p>
        <ul className="mt-1 list-disc pl-5">{review.unmatched.map((u) => <li key={u.className}>{u.className}: {u.count} {u.count === 1 ? "row" : "rows"}</li>)}</ul>
      </div>}
      {review.classes.map((c) => <div key={c.classId} className="border-b border-rule">
        <h3 className="bg-paper px-4 py-2 font-bold">{c.className}</h3>
        {c.issues.length > 0 && <ul className="bg-pen-soft px-4 py-2 text-sm text-pen">{c.issues.map((x, i) => <li key={i}>{where(x.source)}: {x.question}</li>)}<li className="font-semibold">This class is left out until these are fixed.</li></ul>}
        {GROUPS.map(([g, label]) => {
          const rows = c.rows.map((r, i) => ({ r, i, k: `${c.classId}:${i}` })).filter(({ r, k }) => r.group === g && (filter === "all" || decisions[k] === null));
          if (!rows.length) return null;
          return <div key={g}><p className="px-4 pt-3 font-mono text-xs uppercase tracking-wider text-ink-2">{label} · {rows.length}</p>
            <ul className="divide-y divide-rule">{rows.map(({ r, k }) => {
              const chosen = decisions[k];
              const candidates = r.candidates ?? (r.candidate ? [r.candidate] : []);
              const sure = r.elsewhere?.some((e) => e.samePhone);
              return <li key={k} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                <div><p className="font-semibold">{r.name}</p>
                  <p className="text-sm text-ink-2">{where(r.source)}{r.source?.unclear && <span className="text-pen"> · a cell was hard to read, check the original</span>}</p>
                  {r.elsewhere?.map((e) => <p key={e.studentId} className="text-sm text-pen">Already in {e.className}{e.samePhone ? " with the same guardian mobile" : " (same name)"}: {e.openWork} open {e.openWork === 1 ? "task" : "tasks"}, {e.guardians} {e.guardians === 1 ? "guardian" : "guardians"}{e.linked ? ", signed in" : ""}. To change class, move them from People.</p>)}
                </div>
                <Select aria-label={`Import decision for ${r.name}`} value={typeof chosen === "object" && chosen ? `merge:${chosen.mergeInto}` : chosen ?? ""} onChange={(event) => {
                  const v = event.target.value;
                  setDecisions((d) => ({ ...d, [k]: v.startsWith("merge:") ? { mergeInto: v.slice(6) } : v === "new" || v === "skip" ? v : null }));
                }}>
                  <option value="" disabled>Choose an action</option>
                  {r.match !== "exact" && !sure && <option value="new">{r.elsewhere ? "Add as a different student" : "Add as new"}</option>}
                  {candidates.map((cand) => <option key={cand.id} value={`merge:${cand.id}`}>Merge into {cand.name}</option>)}
                  <option value="skip">Skip this row</option>
                </Select>
              </li>;
            })}</ul></div>;
        })}
      </div>)}
    </section>
  );
}
