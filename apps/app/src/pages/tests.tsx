// Test papers (#82): Academic work → Tests. Start blank or draft questions from your own material, edit every
// question (what it tests, its key, its marks), check the student copy, and publish to the students you choose.
// The server checks the same rules (worker/api/paper-rules); the model only drafts, and nothing goes out unpublished.
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ApiProblem, DEMO, api, mockRequest, useMutation } from "../lib/api";
import { targets, type Audience } from "../lib/audience";
import { useAudiencePreview, useGroups } from "../lib/groups";
import { useStore, type State } from "../lib/store";
import { AudiencePicker } from "../ui/AudiencePicker";
import { Button, Card, Empty, Field, Input, LinkButton, PageHeader, ProblemNotice, Select, Tabs, Tag, Textarea, cx, plural } from "../ui/kit";
import { ACCEPT, zonedIso } from "./briefs";
import { paperProblems, studentPaper, type PaperQuestion, type PaperQuestionType } from "../../worker/api/paper-rules";
import type * as T from "../../worker/api/types";

const BASE = "/teacher/work/tests";
const TYPES: Record<PaperQuestionType, string> = { mcq: "Multiple choice", true_false: "True or false", fill: "Fill in the blank", short: "Short answer", long: "Long answer" };
const FLAG: Record<string, string> = {
  source_not_found: "Its source quote isn't in your material: check it, or treat it as your own question.",
  unverified_key: "The answer isn't in the section it came from: check the key.",
  ambiguous_options: "The options don't have one clear right answer.", answer_not_an_option: "The answer isn't one of the options.",
  unsupported_number: "It has a number your material doesn't: check it.", empty_answer: "It has no usable answer.", marks_adjusted: "Its marks were out of range and were changed.",
};
const meId = (s: State) => s.me?.userId ?? "";
const myClasses = (s: State) => s.classes.filter((c) => c.teacherIds.includes(meId(s)));
const newId = () => `q_${Math.random().toString(36).slice(2, 10)}`;
const blank = (type: PaperQuestionType): PaperQuestion => ({ id: newId(), type, prompt: "", options: type === "mcq" ? ["", "", ""] : undefined, answer: type === "true_false" ? "true" : "", marks: 1, difficulty: "medium", tests: "", source: null, flags: [] });
const asProblem = (e: unknown) => (e instanceof ApiProblem ? e : new ApiProblem("Something went wrong.", 0, "internal"));

// ----- API, with a small in-memory version for demo mode -----
const demo = new Map<string, T.TestPaper>();
const DEMO_SECTIONS = [{ id: 0, heading: "Adding fractions", chars: 220 }, { id: 1, heading: "Equivalent fractions", chars: 180 }];
const demoDrafted = (): PaperQuestion[] => [
  { id: newId(), type: "mcq", prompt: "What is 1/5 + 2/5?", options: ["3/5", "3/10", "2/5"], answer: "3/5", marks: 1, difficulty: "easy", tests: "Adding like fractions", source: { documentId: "doc_demo", sectionId: 0, heading: "Adding fractions", quote: "For example, 1/5 + 2/5 = 3/5" }, flags: [] },
  { id: newId(), type: "true_false", prompt: "2/3 and 4/6 are equivalent fractions.", answer: "true", marks: 1, difficulty: "easy", tests: "Equivalent fractions", source: { documentId: "doc_demo", sectionId: 1, heading: "Equivalent fractions", quote: "so 2/3 and 4/6 are equivalent" }, flags: [] },
  { id: newId(), type: "short", prompt: "Who invented fractions?", answer: "The ancient Egyptians.", rubric: "Names Egypt", marks: 2, difficulty: "medium", tests: "History", source: null, flags: ["source_not_found"] },
];
const papers = {
  list: () => (DEMO ? mockRequest(() => [...demo.values()]) : api<T.TestPaper[]>("/api/tests")),
  get: (id: string) => (DEMO ? mockRequest(() => { const p = demo.get(id); if (!p) throw new ApiProblem("That paper isn't there.", 404, "not_found"); return p; }) : api<T.TestPaper>(`/api/tests/${encodeURIComponent(id)}`)),
  create: (key: string, r: T.CreateTestPaperReq) => (DEMO ? mockRequest(() => { const p: T.TestPaper = { id: `tp_${demo.size + 1}`, classId: r.classId, title: r.title, subject: r.subject ?? null, durationMin: r.durationMin, totalMarks: r.totalMarks, questions: [], state: "draft", version: 1, assignmentId: null, updatedAt: new Date().toISOString() }; demo.set(p.id, p); return p; })
    : api<T.TestPaper>("/api/tests", { method: "POST", idemKey: key, body: r })),
  save: (key: string, p: T.TestPaper) => (DEMO ? mockRequest(() => { const n = { ...p, version: p.version + 1 }; demo.set(p.id, n); return n; })
    : api<T.TestPaper>(`/api/tests/${encodeURIComponent(p.id)}`, { method: "PUT", idemKey: key, body: { version: p.version, title: p.title, subject: p.subject ?? undefined, durationMin: p.durationMin, totalMarks: p.totalMarks, questions: p.questions } })),
  async upload(key: string, classId: string, file: File) {
    if (DEMO) return mockRequest(() => ({ documentId: "doc_demo", sections: DEMO_SECTIONS }));
    const form = new FormData();
    form.append("file", file);
    const doc = await api<T.Document>(`/api/classes/${encodeURIComponent(classId)}/documents`, { method: "POST", idemKey: `${key}:file`, body: form });
    return api<T.DocumentExtract>(`/api/documents/${encodeURIComponent(doc.id)}/extract`, { method: "POST", idemKey: `${key}:extract`, body: {} });
  },
  draft: (key: string, p: T.TestPaper, r: Omit<T.DraftTestQuestionsReq, "version">) => (DEMO ? mockRequest(() => { const n = { ...p, version: p.version + 1, questions: [...p.questions, ...demoDrafted()] }; demo.set(p.id, n); return { paper: n, added: 3, withheld: 0, modelAvailable: true }; }, 700)
    : api<T.DraftTestQuestionsRes>(`/api/tests/${encodeURIComponent(p.id)}/draft`, { method: "POST", idemKey: key, body: { ...r, version: p.version } })),
  redraft: (key: string, p: T.TestPaper, qid: string) => (DEMO ? mockRequest(() => { const n = { ...p, version: p.version + 1, questions: p.questions.map((q) => (q.id === qid ? { ...q, prompt: `${q.prompt} (re-drafted)` } : q)) }; demo.set(p.id, n); return { paper: n, added: 1, withheld: 0, modelAvailable: true }; }, 600)
    : api<T.DraftTestQuestionsRes>(`/api/tests/${encodeURIComponent(p.id)}/questions/${encodeURIComponent(qid)}/redraft`, { method: "POST", idemKey: key, body: { version: p.version } })),
  publish: (key: string, p: T.TestPaper, r: Omit<T.PublishTestPaperReq, "version">) => (DEMO ? mockRequest(() => { const n = { ...p, state: "published" as const, assignmentId: "a_demo_test" }; demo.set(p.id, n); return n; })
    : api<T.TestPaper>(`/api/tests/${encodeURIComponent(p.id)}/publish`, { method: "POST", idemKey: key, body: { ...r, version: p.version } })),
};

function WorkTabs() {
  return (
    <>
      <PageHeader title="Academic work"><LinkButton to="/teacher/work/new" tone="bus">New assignment</LinkButton></PageHeader>
      <Tabs items={[["/teacher/work", "Assignments"], ["/teacher/work/briefs", "Briefs to review"], [BASE, "Tests"], ["/teacher/work/library", "Library"]]} />
    </>
  );
}

// ----- list and new test -----
export function TestsPage() {
  const s = useStore(), nav = useNavigate();
  const classes = myClasses(s);
  const [list, setList] = useState<T.TestPaper[] | null>(null);
  const [err, setErr] = useState<ApiProblem | null>(null);
  const [form, setForm] = useState({ classId: classes[0]?.id ?? "", title: "", durationMin: 40, totalMarks: 20 });
  const load = () => papers.list().then(setList, (e) => setErr(asProblem(e)));
  useEffect(() => { void load(); }, []);
  const create = useMutation(async (key: string) => { const p = await papers.create(key, { ...form, title: form.title.trim() }); nav(`${BASE}/${p.id}`); });
  return (
    <>
      <WorkTabs />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_340px]">
        <section aria-labelledby="tests-h" className="min-w-0 space-y-3">
          <h2 id="tests-h" className="text-lg font-bold">Your tests</h2>
          {err ? <ProblemNotice problem={err} onRetry={() => void load()} /> : !list ? <p role="status" className="text-ink-2">Loading tests…</p>
            : !list.length ? <Empty title="No tests yet">Start one with the form: begin blank, or draft questions from your own material.</Empty>
            : <ul className="space-y-3">{list.map((p) => (
              <li key={p.id}><Link to={`${BASE}/${p.id}`} className="flex items-center justify-between gap-3 rounded-lg border-2 border-ink bg-white p-4 shadow-slip-sm hover:bg-bus-soft">
                <span className="min-w-0"><span className="block break-words font-semibold">{p.title}</span>
                  <span className="text-sm text-ink-2">{s.classes.find((c) => c.id === p.classId)?.name ?? "Class"} · {p.questions.length} question{p.questions.length === 1 ? "" : "s"} · {p.totalMarks} marks</span></span>
                <Tag tone={p.state === "published" ? "go" : "pen"}>{p.state === "published" ? "Published" : "Draft"}</Tag>
              </Link></li>
            ))}</ul>}
        </section>
        <Card className="h-fit space-y-4 p-5">
          <h2 className="text-lg font-bold">New test</h2>
          {!classes.length ? <p className="text-ink-2">You can make a test once you teach a class.</p> : (
            <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void create.run(); }}>
              <Field label="Class"><Select value={form.classId} onChange={(e) => setForm({ ...form, classId: e.target.value })}>{classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>
              <Field label="Title"><Input value={form.title} maxLength={160} onChange={(e) => setForm({ ...form, title: e.target.value })} /></Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Minutes"><Input type="number" min={5} max={360} value={form.durationMin} onChange={(e) => setForm({ ...form, durationMin: Number(e.target.value) })} /></Field>
                <Field label="Total marks"><Input type="number" min={1} max={500} value={form.totalMarks} onChange={(e) => setForm({ ...form, totalMarks: Number(e.target.value) })} /></Field>
              </div>
              {create.error && <ProblemNotice compact problem={create.error} />}
              <Button className="w-full" tone="bus" loading={create.pending} disabled={!form.title.trim() || !form.classId}>{create.pending ? "Creating…" : "Start the test"}</Button>
            </form>
          )}
        </Card>
      </div>
    </>
  );
}

// ----- the editor -----
export function TestEditor() {
  const { id = "" } = useParams();
  const [saved, setSaved] = useState<T.TestPaper | null>(null); // the server's copy
  const [p, setP] = useState<T.TestPaper | null>(null); // the teacher's working copy
  const [err, setErr] = useState<ApiProblem | null>(null);
  const [view, setView] = useState<"teacher" | "student">("teacher");
  const load = () => papers.get(id).then((x) => { setSaved(x); setP(x); setErr(null); }, (e) => setErr(asProblem(e)));
  useEffect(() => { void load(); }, [id]);
  const dirty = !!p && !!saved && JSON.stringify(p) !== JSON.stringify(saved);
  const problems = useMemo(() => (p ? paperProblems(p.questions, p.totalMarks) : []), [p]);
  const adopt = (x: T.TestPaper) => { setSaved(x); setP(x); };
  const save = useMutation(async (key: string) => adopt(await papers.save(key, p!)));
  const [busyDraft, setBusyDraft] = useState(false);
  const [redraftNote, setRedraftNote] = useState("");
  const redraft = useMutation(async (key: string, qid: string) => {
    setRedraftNote("");
    const r = await papers.redraft(key, saved!, qid);
    adopt(r.paper);
    if (!r.added) setRedraftNote(r.modelAvailable ? "No new version came back for that question; it's unchanged. Edit it by hand or try again." : "Drafting isn't available right now; the question is unchanged.");
  });
  if (err) return <><WorkTabs /><ProblemNotice problem={err} onRetry={() => void load()} /></>;
  if (!p || !saved) return <><WorkTabs /><p role="status" className="text-ink-2">Opening the test…</p></>;
  // while a save or draft is on its way back, the editor waits: its reply replaces the working copy
  const locked = p.state === "published" || save.pending || redraft.pending || busyDraft;
  const set = (patch: Partial<T.TestPaper>) => setP({ ...p, ...patch });
  const setQ = (i: number, patch: Partial<PaperQuestion>) => set({ questions: p.questions.map((q, k) => (k === i ? { ...q, ...patch } : q)) });
  const move = (i: number, d: -1 | 1) => { const qs = [...p.questions]; const [q] = qs.splice(i, 1); qs.splice(i + d, 0, q!); set({ questions: qs }); };
  const sum = p.questions.reduce((a, q) => a + (Number.isFinite(q.marks) ? q.marks : 0), 0);
  return (
    <>
      <WorkTabs />
      <p className="mb-2"><Link to={BASE} className="inline-flex min-h-11 items-center text-sm underline">← Tests</Link></p>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_340px]">
        <div className="min-w-0 space-y-4">
          <Card className="space-y-3 p-5">
            <Field label="Title"><Input value={p.title} disabled={locked} maxLength={160} onChange={(e) => set({ title: e.target.value })} /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Minutes"><Input type="number" min={5} max={360} disabled={locked} value={p.durationMin} onChange={(e) => set({ durationMin: Number(e.target.value) })} /></Field>
              <Field label="Total marks"><Input type="number" min={1} max={500} disabled={locked} value={p.totalMarks} onChange={(e) => set({ totalMarks: Number(e.target.value) })} /></Field>
            </div>
            <p role="status" className={cx("text-sm font-semibold", sum === p.totalMarks ? "text-go" : "text-pen")}>Questions add up to {sum} of {p.totalMarks} marks.</p>
            <div className="flex flex-wrap gap-2" role="group" aria-label="View">
              <Button type="button" tone={view === "teacher" ? "ink" : "ghost"} aria-pressed={view === "teacher"} onClick={() => setView("teacher")}>Teacher copy</Button>
              <Button type="button" tone={view === "student" ? "ink" : "ghost"} aria-pressed={view === "student"} onClick={() => setView("student")}>Student preview</Button>
            </div>
          </Card>
          {view === "student" ? (
            <Card as="article" className="border-dashed p-5"><h2 className="mb-2 font-mono text-xs uppercase tracking-wider text-ink-2">What students see (no answers)</h2>
              <div className="whitespace-pre-wrap break-words">{studentPaper(p)}</div></Card>
          ) : (
            <>
              {!p.questions.length && <Empty title="No questions yet">Draft some from your material, or add your own below.</Empty>}
              <ol className="space-y-4">{p.questions.map((q, i) => (
                <li key={q.id}><QuestionCard q={q} n={i + 1} last={i === p.questions.length - 1} locked={locked}
                  problems={problems.filter((x) => x.questionId === q.id).map((x) => x.problem)}
                  onChange={(patch) => setQ(i, patch)} onMove={(d) => move(i, d)} onDelete={() => set({ questions: p.questions.filter((_, k) => k !== i) })}
                  onRedraft={q.source && !dirty ? () => void redraft.run(q.id) : undefined} redrafting={redraft.pending && redraft.pendingArgs?.[0] === q.id} /></li>
              ))}</ol>
              {redraft.error && <ProblemNotice compact problem={redraft.error} />}
              {redraftNote && <p role="status" className="text-sm">{redraftNote}</p>}
              {!locked && (
                <div className="flex flex-wrap items-center gap-2"><span className="text-sm font-semibold">Add a question:</span>
                  {(Object.keys(TYPES) as PaperQuestionType[]).map((t) => <Button key={t} type="button" tone="ghost" onClick={() => set({ questions: [...p.questions, blank(t)] })}>{TYPES[t]}</Button>)}</div>
              )}
            </>
          )}
          {saved.state === "draft" && (
            <div className="sticky bottom-20 flex flex-wrap items-center gap-2 rounded-lg border-2 border-ink bg-white p-3 lg:bottom-4">
              <Button tone="bus" loading={save.pending} disabled={!dirty} onClick={() => void save.run()}>{save.pending ? "Saving…" : dirty ? "Save changes" : "Saved"}</Button>
              {dirty && <Button tone="ghost" type="button" onClick={() => setP(saved)}>Undo changes</Button>}
              {save.error && <ProblemNotice compact problem={save.error} />}
            </div>
          )}
        </div>
        <div className="space-y-4">
          {saved.state === "draft" && <DraftPanel paper={saved} dirty={dirty} onDrafted={adopt} onBusy={setBusyDraft} />}
          <PublishPanel paper={saved} dirty={dirty} problems={problems.map((x) => x.problem)} onPublished={adopt} />
          {saved.state === "published" && <Card className="p-5"><p>Published. Students see the paper as the assignment; the answers stay with you. <Link className="underline" to={`/teacher/work/${saved.assignmentId}`}>Open the assignment</Link></p></Card>}
        </div>
      </div>
    </>
  );
}

function QuestionCard({ q, n, last, locked, problems, onChange, onMove, onDelete, onRedraft, redrafting }: {
  q: PaperQuestion; n: number; last: boolean; locked: boolean; problems: string[]; onChange: (p: Partial<PaperQuestion>) => void;
  onMove: (d: -1 | 1) => void; onDelete: () => void; onRedraft?: () => void; redrafting: boolean;
}) {
  const written = q.type === "short" || q.type === "long";
  return (
    <Card className={cx("space-y-3 p-4", q.flags.length > 0 && "border-dashed")} as="div">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-bold">Question {n} · {TYPES[q.type]}</h3>
        {!locked && (
          <div className="flex flex-wrap gap-1">
            <Button type="button" tone="ghost" disabled={n === 1} aria-label={`Move question ${n} up`} onClick={() => onMove(-1)}>↑</Button>
            <Button type="button" tone="ghost" disabled={last} aria-label={`Move question ${n} down`} onClick={() => onMove(1)}>↓</Button>
            {onRedraft && <Button type="button" tone="ghost" loading={redrafting} onClick={onRedraft}>{redrafting ? "Re-drafting…" : "Re-draft"}</Button>}
            <Button type="button" tone="ghost" aria-label={`Delete question ${n}`} onClick={onDelete}>Delete</Button>
          </div>
        )}
      </div>
      {q.flags.map((f) => <p key={f} className="rounded-md border-2 border-dashed border-ink/50 p-2 text-sm">{FLAG[f] ?? f}</p>)}
      <Field label="Question"><Textarea rows={2} disabled={locked} value={q.prompt} onChange={(e) => onChange({ prompt: e.target.value })} /></Field>
      {q.type === "mcq" && (
        <Field label="Options, one per line"><Textarea rows={4} disabled={locked} value={(q.options ?? []).join("\n")} onChange={(e) => onChange({ options: e.target.value.split("\n") })} /></Field>
      )}
      {q.type === "true_false" ? (
        <Field label="Answer"><Select disabled={locked} value={q.answer} onChange={(e) => onChange({ answer: e.target.value })}><option value="true">True</option><option value="false">False</option></Select></Field>
      ) : (
        <Field label={q.type === "mcq" ? "Correct option (copy it exactly)" : written ? "Model answer" : "Answer"}><Textarea rows={written ? 3 : 1} disabled={locked} value={q.answer} onChange={(e) => onChange({ answer: e.target.value })} /></Field>
      )}
      {written && <Field label="Rubric: what earns the marks"><Textarea rows={2} disabled={locked} value={q.rubric ?? ""} onChange={(e) => onChange({ rubric: e.target.value })} /></Field>}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Field label="Marks"><Input type="number" min={1} max={100} disabled={locked} value={q.marks} onChange={(e) => onChange({ marks: Number(e.target.value) })} /></Field>
        <Field label="Difficulty"><Select disabled={locked} value={q.difficulty} onChange={(e) => onChange({ difficulty: e.target.value as PaperQuestion["difficulty"] })}><option value="easy">Easy</option><option value="medium">Medium</option><option value="hard">Hard</option></Select></Field>
        <div className="col-span-2 sm:col-span-1"><Field label="What it tests"><Input disabled={locked} value={q.tests} maxLength={200} onChange={(e) => onChange({ tests: e.target.value })} /></Field></div>
      </div>
      {q.source && <p className="border-l-4 border-bus pl-3 text-sm"><span className="text-ink-2">From “{q.source.heading}”:</span> “{q.source.quote}”</p>}
      {problems.map((x) => <p key={x} role="alert" className="text-sm font-semibold text-pen">{x}</p>)}
    </Card>
  );
}

function DraftPanel({ paper, dirty, onDrafted, onBusy }: { paper: T.TestPaper; dirty: boolean; onDrafted: (p: T.TestPaper) => void; onBusy: (b: boolean) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [doc, setDoc] = useState<{ documentId: string; sections: T.ExtractSection[] } | null>(null);
  const [chosen, setChosen] = useState<number[]>([]);
  const [mix, setMix] = useState<Record<PaperQuestionType, number>>({ mcq: 3, true_false: 2, fill: 2, short: 2, long: 0 });
  const [note, setNote] = useState("");
  const read = useMutation(async (key: string) => { const x = await papers.upload(key, paper.classId, file!); setDoc({ documentId: x.documentId, sections: x.sections }); setChosen(x.sections.map((sx) => sx.id).slice(0, 8)); });
  const draft = useMutation(async (key: string) => {
    onBusy(true);
    const r = await papers.draft(key, paper, { documentId: doc!.documentId, sectionIds: chosen, mix }).finally(() => onBusy(false));
    onDrafted(r.paper);
    setNote(!r.modelAvailable ? "Drafting isn't available right now. Your paper is unchanged; add questions by hand." : `Added ${r.added} question${r.added === 1 ? "" : "s"} at the end.${r.withheld ? ` ${r.withheld} section${r.withheld === 1 ? " was" : "s were"} left out because it reads like an instruction to the system.` : ""}`);
  });
  const total = Object.values(mix).reduce((a, b) => a + b, 0);
  return (
    <Card className="space-y-4 p-5">
      <h2 className="text-lg font-bold">Draft from your material</h2>
      <Field label="Teaching material" hint="PDF, Word (.docx) or a photo. It's read once; choose the sections below."><Input type="file" accept={ACCEPT} onChange={(e) => { setFile(e.target.files?.[0] ?? null); setDoc(null); }} /></Field>
      {!doc && <Button type="button" tone="ghost" loading={read.pending} disabled={!file} onClick={() => void read.run()}>{read.pending ? "Reading…" : "Read the file"}</Button>}
      {read.error && <ProblemNotice compact problem={read.error} />}
      {doc && (
        <fieldset className="space-y-1"><legend className="mb-1 text-sm font-semibold">Sections to draft from (up to 8)</legend>
          {doc.sections.map((sx) => (
            <label key={sx.id} className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={chosen.includes(sx.id)} disabled={!chosen.includes(sx.id) && chosen.length >= 8}
              onChange={(e) => setChosen(e.target.checked ? [...chosen, sx.id] : chosen.filter((x) => x !== sx.id))} />{sx.heading}</label>
          ))}
        </fieldset>
      )}
      {doc && (
        <div className="grid grid-cols-2 gap-2">{(Object.keys(TYPES) as PaperQuestionType[]).map((t) => (
          <Field key={t} label={TYPES[t]}><Input type="number" min={0} max={20} value={mix[t]} onChange={(e) => setMix({ ...mix, [t]: Math.max(0, Number(e.target.value)) })} /></Field>
        ))}</div>
      )}
      {doc && <Button type="button" tone="bus" className="w-full" loading={draft.pending} disabled={dirty || !chosen.length || !total || total > 20} onClick={() => void draft.run()}>
        {dirty ? "Save your changes first" : draft.pending ? "Drafting…" : total > 20 ? "At most 20 at a time" : `Draft ${total} question${total === 1 ? "" : "s"}`}</Button>}
      {draft.error && <ProblemNotice compact problem={draft.error} />}
      {note && <p role="status" className="text-sm">{note}</p>}
      <p className="text-xs text-ink-2">Drafted questions come from the sections you choose and are added at the end; nothing you wrote changes. Each one says where it came from, and anything the checks couldn't confirm is marked.</p>
    </Card>
  );
}

function PublishPanel({ paper, dirty, problems, onPublished }: { paper: T.TestPaper; dirty: boolean; problems: string[]; onPublished: (p: T.TestPaper) => void }) {
  const s = useStore();
  const [audience, setAudience] = useState<Audience>({ mode: "class" });
  const [due, setDue] = useState("");
  const grp = useGroups(paper.classId);
  const pv = useAudiencePreview(paper.classId, audience, s.students, grp.groups);
  const tz = s.school.timezone || "Asia/Kolkata";
  const pub = useMutation(async (key: string) => onPublished(await papers.publish(key, paper, { dueAt: zonedIso(due, tz), targets: targets(audience, paper.classId), audienceHash: pv.counts?.audienceHash })));
  if (paper.state === "published") return null;
  const blocked = dirty ? "Save your changes first" : problems.length ? `Fix ${problems.length} problem${problems.length === 1 ? "" : "s"} first` : !due ? "Choose when it's due" : "";
  return (
    <Card className="space-y-4 p-5">
      <h2 className="text-lg font-bold">Publish</h2>
      {problems.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm text-pen">{problems.slice(0, 6).map((x) => <li key={x}>{x}</li>)}</ul>}
      <AudiencePicker classId={paper.classId} students={s.students} groups={grp.groups} groupsAvailable={grp.available} value={audience} onChange={setAudience} counts={pv.counts} />
      <Field label="Due" hint={`School time (${tz.replace("_", " ")}).`}><Input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} /></Field>
      {pub.error && <ProblemNotice compact problem={pub.error} />}
      <Button tone="go" className="w-full" loading={pub.pending} disabled={!!blocked || !pv.counts?.recipients} onClick={() => void pub.run()}>
        {blocked || (pub.pending ? "Publishing…" : `Publish to ${plural(pv.counts?.recipients ?? 0, "student")}`)}</Button>
      <p className="text-xs text-ink-2">Students get the questions, options and marks. Answers, rubrics and sources stay with you. A published paper can't be edited.</p>
    </Card>
  );
}
