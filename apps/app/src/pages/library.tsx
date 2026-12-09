// School document library (#80): publish documents to staff, the school or a class, keep their versions, and ask
// questions answered from them with sources that open at the cited section. The server decides who sees what
// (worker/api/library); this page shows what it returns. Admin: Settings → Library. Teacher: Academic work → Library.
import { useEffect, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import { ApiProblem, DEMO, api, mockRequest, useMutation } from "../lib/api";
import { useStore } from "../lib/store";
import { Button, Card, Empty, Field, Input, LinkButton, PageHeader, ProblemNotice, Select, Tabs, Tag } from "../ui/kit";
import { ACCEPT } from "./briefs";
import { SettingsTabs } from "./channels";
import type * as T from "../../worker/api/types";

const MAX_MB = 20;
const STATE: Record<T.LibraryDoc["state"], [string, "plain" | "go" | "pen"]> = { draft: ["Draft", "pen"], published: ["Published", "go"], superseded: ["Earlier version", "plain"] };
const AUDIENCE: Record<T.LibraryDoc["audience"], string> = { staff: "Staff", school: "Whole school", class: "One class" };
const asProblem = (e: unknown) => (e instanceof ApiProblem ? e : new ApiProblem("Something went wrong.", 0, "internal"));

// ----- API (a small fixed library in demo mode, so the page can be tried without a server) -----
const DEMO_DOCS: T.LibraryDoc[] = [
  { id: "lib_pol2", documentId: "doc_p2", seriesId: "ser_pol", version: 2, title: "Family communication policy", kind: "policy", audience: "school", classId: null, state: "published", publishedAt: "2026-12-01T09:00:00Z", createdAt: "2026-12-01T08:00:00Z" },
  { id: "lib_pol1", documentId: "doc_p1", seriesId: "ser_pol", version: 1, title: "Family communication policy", kind: "policy", audience: "school", classId: null, state: "superseded", publishedAt: "2026-06-01T09:00:00Z", createdAt: "2026-06-01T08:00:00Z" },
  { id: "lib_hb", documentId: "doc_hb", seriesId: "ser_hb", version: 1, title: "Staff handbook", kind: "policy", audience: "staff", classId: null, state: "draft", publishedAt: null, createdAt: "2026-12-05T08:00:00Z" },
];
const DEMO_SECTIONS: Record<string, { heading: string; text: string }[]> = {
  lib_pol2: [{ heading: "Reminders", text: "From January, parents receive reminders between 8 am and 8 pm on school days only. No reminders are sent on Sundays or holidays." }, { heading: "Fees", text: "Term fees are paid at the office counter or online within the first 10 days of each term." }],
  lib_pol1: [{ heading: "Reminders", text: "Parents receive reminders between 7 am and 9 pm on school days." }],
  lib_hb: [{ heading: "Cover duty", text: "Teachers on cover duty sign the register in the staff room before 8 am." }],
};
const lib = {
  // demo: drafts and history are the admin's, as the server would show them
  list: (admin: boolean) => (DEMO ? mockRequest(() => DEMO_DOCS.filter((d) => admin || d.state === "published")) : api<T.LibraryDoc[]>("/api/library")),
  section: (id: string, sid: number) => (DEMO ? mockRequest(() => {
    const doc = DEMO_DOCS.find((d) => d.id === id), parts = DEMO_SECTIONS[id] ?? [];
    if (!doc || !parts[sid]) throw new ApiProblem("That section isn't there.", 404, "not_found");
    return { doc, section: { id: sid, ...parts[sid]! }, headings: parts.map((p, i) => ({ id: i, heading: p.heading })) } satisfies T.LibrarySection;
  }) : api<T.LibrarySection>(`/api/library/${encodeURIComponent(id)}/sections/${sid}`)),
  ask: (key: string, question: string) => (DEMO ? mockRequest((): T.LibraryAnswerRes => /remind/i.test(question)
    ? { status: "answered", answer: "Parents receive reminders between 8 am and 8 pm on school days only.", withheld: 0, excerpts: [],
      citations: [{ entryId: "lib_pol2", title: "Family communication policy", version: 2, kind: "policy", sectionId: 0, heading: "Reminders", quote: "parents receive reminders between 8 am and 8 pm on school days only" }] }
    : { status: "not_found", answer: "That isn't in the school's documents.", citations: [], excerpts: [], withheld: 0 }, 600)
    : api<T.LibraryAnswerRes>("/api/library/ask", { method: "POST", idemKey: key, body: { question } })),
  async add(key: string, r: { file: File; classId: string } & Omit<T.LibraryCreateReq, "documentId">) {
    if (DEMO) return mockRequest(() => undefined);
    const form = new FormData();
    form.append("file", r.file);
    const doc = await api<T.Document>(`/api/classes/${encodeURIComponent(r.classId)}/documents`, { method: "POST", idemKey: `${key}:file`, body: form });
    const { file: _f, classId: uploadClass, ...rest } = r;
    return api<T.LibraryDoc>("/api/library", { method: "POST", idemKey: key, body: { ...rest, documentId: doc.id, ...(r.audience === "class" ? { classId: uploadClass } : {}) } });
  },
  publish: (key: string, id: string) => (DEMO ? mockRequest(() => undefined) : api<T.LibraryDoc>(`/api/library/${encodeURIComponent(id)}/publish`, { method: "POST", idemKey: key, body: {} })),
};

// ----- headers: the library is a tab of Settings (admin) and Academic work (teacher) -----
export const LIBRARY_BASE = { admin: "/admin/settings/library", teacher: "/teacher/work/library" } as const;
type Base = (typeof LIBRARY_BASE)[keyof typeof LIBRARY_BASE];
function Header({ base }: { base: Base }) {
  return base === LIBRARY_BASE.admin
    ? <><PageHeader title="Settings" /><SettingsTabs /></>
    : <><PageHeader title="Academic work"><LinkButton to="/teacher/work/new" tone="bus">New assignment</LinkButton></PageHeader><Tabs items={[["/teacher/work", "Assignments"], ["/teacher/work/briefs", "Briefs to review"], ["/teacher/work/tests", "Tests"], [LIBRARY_BASE.teacher, "Library"]]} /></>;
}
const sourceLabel = (s: T.LibrarySource) => `${s.title} · version ${s.version} · ${s.heading}`;

// ----- the page -----
export function LibraryPage({ base }: { base: Base }) {
  const admin = useStore().me?.role === "admin";
  const [docs, setDocs] = useState<T.LibraryDoc[] | null>(null);
  const [err, setErr] = useState<ApiProblem | null>(null);
  const load = () => lib.list(admin).then((d) => { setDocs(d); setErr(null); }, (e) => setErr(asProblem(e)));
  useEffect(() => { void load(); }, []);
  return (
    <>
      <Header base={base} />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_360px]">
        <div className="min-w-0 space-y-6">
          <Ask base={base} />
          <section aria-labelledby="lib-docs" className="space-y-3">
            <h2 id="lib-docs" className="text-lg font-bold">Documents</h2>
            {err ? <ProblemNotice problem={err} onRetry={() => void load()} />
              : !docs ? <p role="status" className="text-ink-2">Loading documents…</p>
              : <DocList docs={docs} base={base} onChange={() => void load()} />}
          </section>
        </div>
        <AddDocument docs={docs ?? []} onAdded={() => void load()} />
      </div>
    </>
  );
}

function Ask({ base }: { base: Base }) {
  const [question, setQuestion] = useState("");
  const [res, setRes] = useState<T.LibraryAnswerRes | null>(null);
  const m = useMutation(async (key: string, q: string) => setRes(await lib.ask(key, q)));
  return (
    <Card className="space-y-3 p-5">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (question.trim().length >= 3) void m.run(question.trim()); }}>
        <Field label="Ask the school's documents" hint="For example: When can parents receive reminders?">
          <Input value={question} maxLength={500} onChange={(e) => setQuestion(e.target.value)} />
        </Field>
        <Button tone="bus" loading={m.pending} disabled={question.trim().length < 3}>{m.pending ? "Looking…" : "Ask"}</Button>
      </form>
      {m.error && <ProblemNotice compact problem={m.error} />}
      {res && <AnswerView res={res} base={base} />}
    </Card>
  );
}

function AnswerView({ res, base }: { res: T.LibraryAnswerRes; base: Base }) {
  const open = (s: T.LibrarySource) => `${base}/${encodeURIComponent(s.entryId)}/${s.sectionId}`;
  return (
    <div role="status" className="space-y-3 border-t-2 border-ink/10 pt-3">
      <p className={res.status === "answered" || res.status === "conflict" ? "font-semibold" : "text-ink-2"}>{res.answer}</p>
      {res.citations.length > 0 && (
        <div><h3 className="font-mono text-xs uppercase tracking-wider text-ink-2">Sources</h3>
          <ul className="mt-1 space-y-2">{res.citations.map((c, i) => (
            <li key={i}><Link className="underline" to={open(c)}>{sourceLabel(c)}</Link><blockquote className="mt-1 border-l-4 border-bus pl-3 text-sm">“{c.quote}”</blockquote></li>
          ))}</ul></div>
      )}
      {res.excerpts.length > 0 && (
        <div><h3 className="font-mono text-xs uppercase tracking-wider text-ink-2">{res.status === "conflict" ? "What each document says" : "Closest passages"}</h3>
          <ul className="mt-1 space-y-2">{res.excerpts.map((x, i) => (
            <li key={i}><Link className="underline" to={open(x)}>{sourceLabel(x)}</Link><p className="mt-1 text-sm">{x.text}</p></li>
          ))}</ul></div>
      )}
      {res.withheld > 0 && <p className="text-sm text-pen">{res.withheld === 1 ? "One passage was" : `${res.withheld} passages were`} left out because it reads like an instruction to the system. Check the document before relying on it.</p>}
    </div>
  );
}

// One row per document; earlier versions fold under it.
function DocList({ docs, base, onChange }: { docs: T.LibraryDoc[]; base: Base; onChange: () => void }) {
  const publish = useMutation(async (key: string, id: string) => { await lib.publish(key, id); onChange(); });
  if (!docs.length) return <Empty title="No documents yet">Add a policy or class material with the form, then publish it.</Empty>;
  const series = new Map<string, T.LibraryDoc[]>();
  for (const d of docs) series.set(d.seriesId, [...(series.get(d.seriesId) ?? []), d]);
  return (
    <>
      {publish.error && <ProblemNotice compact problem={publish.error} />}
      <ul className="space-y-3">{[...series.values()].map((vs) => {
        const sorted = [...vs].sort((a, b) => b.version - a.version);
        const main = sorted.find((d) => d.state === "published") ?? sorted[0]!;
        const others = sorted.filter((d) => d !== main);
        return (
          <li key={main.seriesId}><Card className="space-y-2 p-4" as="div">
            <DocRow d={main} base={base} action={main.state === "draft" && <PublishButton id={main.id} m={publish} />} />
            {others.length > 0 && (
              <details className="text-sm"><summary className="cursor-pointer py-2 underline">Other versions ({others.length})</summary>
                <ul className="space-y-2 pl-3">{others.map((d) => <li key={d.id}><DocRow d={d} base={base} action={d.state === "draft" && <PublishButton id={d.id} m={publish} />} /></li>)}</ul>
              </details>
            )}
          </Card></li>
        );
      })}</ul>
    </>
  );
}
function PublishButton({ id, m }: { id: string; m: { run: (id: string) => Promise<boolean>; pending: boolean; pendingArgs: [string] | null } }) {
  const busy = m.pending && m.pendingArgs?.[0] === id;
  return <Button tone="bus" loading={busy} disabled={m.pending} onClick={() => void m.run(id)}>{busy ? "Publishing…" : "Publish"}</Button>;
}
function DocRow({ d, base, action }: { d: T.LibraryDoc; base: Base; action?: ReactNode }) {
  const [label, tone] = STATE[d.state];
  const s = useStore();
  const cls = d.classId ? s.classes.find((c) => c.id === d.classId)?.name ?? "a class" : null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="min-w-0">
        <Link to={`${base}/${encodeURIComponent(d.id)}/0`} className="block break-words font-semibold underline">{d.title}</Link>
        <span className="text-sm text-ink-2">Version {d.version} · {d.kind === "policy" ? "Policy" : "Material"} · {cls ?? AUDIENCE[d.audience]}{d.publishedAt ? ` · published ${new Date(d.publishedAt).toLocaleDateString()}` : ""}</span>
      </span>
      <span className="flex items-center gap-2"><Tag tone={tone}>{label}</Tag>{action}</span>
    </div>
  );
}

function AddDocument({ docs, onAdded }: { docs: T.LibraryDoc[]; onAdded: () => void }) {
  const s = useStore();
  const admin = s.me?.role === "admin";
  const classes = admin ? s.classes : s.classes.filter((c) => c.teacherIds.includes(s.me?.userId ?? ""));
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<"policy" | "material">(admin ? "policy" : "material");
  const [audience, setAudience] = useState<T.LibraryDoc["audience"]>(admin ? "school" : "class");
  const [classId, setClassId] = useState(classes[0]?.id ?? "");
  const [seriesId, setSeriesId] = useState("");
  const [done, setDone] = useState(false);
  const tooBig = !!file && file.size > MAX_MB * 1024 * 1024;
  // a teacher can add versions only to their own classes' materials; the server checks this too
  const series = [...new Map(docs.filter((d) => admin || (d.audience === "class" && classes.some((c) => c.id === d.classId))).map((d) => [d.seriesId, d])).values()];
  const m = useMutation(async (key: string) => {
    await lib.add(key, { file: file!, classId, title: title.trim(), kind, audience, ...(seriesId ? { seriesId } : {}) });
    setDone(true); setFile(null); setTitle(""); setSeriesId(""); onAdded();
  });
  if (!classes.length) return <Empty title="No class yet">Documents are uploaded through a class you teach.</Empty>;
  return (
    <Card className="h-fit space-y-4 p-5">
      <h2 className="text-lg font-bold">Add a document</h2>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); setDone(false); void m.run(); }}>
        <Field label="File" hint={`PDF, Word (.docx) or a photo, up to ${MAX_MB} MB.`}>
          <Input type="file" accept={ACCEPT} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </Field>
        {tooBig && <p role="alert" className="text-sm font-semibold text-pen">That file is over {MAX_MB} MB.</p>}
        <Field label="Title"><Input value={title} maxLength={160} onChange={(e) => setTitle(e.target.value)} /></Field>
        {series.length > 0 && (
          <Field label="New version of" hint="Publishing it replaces the current version; the old one stays in the history for staff.">
            <Select value={seriesId} onChange={(e) => { setSeriesId(e.target.value); const d = series.find((x) => x.seriesId === e.target.value); if (d) { setTitle(d.title); setKind(d.kind); setAudience(d.audience); if (d.classId) setClassId(d.classId); } }}>
              <option value="">A new document</option>
              {series.map((d) => <option key={d.seriesId} value={d.seriesId}>{d.title}</option>)}
            </Select>
          </Field>
        )}
        {admin && <Field label="Kind"><Select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}><option value="policy">Policy</option><option value="material">Material</option></Select></Field>}
        {admin && (
          <Field label="Who can read it" hint="Whole school includes students and families.">
            <Select value={audience} disabled={!!seriesId} onChange={(e) => setAudience(e.target.value as typeof audience)}>
              <option value="school">Whole school</option><option value="staff">Staff only</option><option value="class">One class</option>
            </Select>
          </Field>
        )}
        <Field label={audience === "class" ? "Class" : "Upload through class"} hint={audience === "class" ? undefined : "Files are stored with a class; readers are set above."}>
          <Select value={classId} disabled={!!seriesId && audience === "class"} onChange={(e) => setClassId(e.target.value)}>{classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select>
        </Field>
        {m.error && <ProblemNotice compact problem={m.error} />}
        {done && <p role="status" className="text-sm font-semibold text-go">Added as a draft. Publish it from the list when it's ready.</p>}
        <Button className="w-full" tone="bus" loading={m.pending} disabled={!file || tooBig || !title.trim() || !classId}>{m.pending ? "Uploading…" : "Add as draft"}</Button>
      </form>
    </Card>
  );
}

// ----- one section, opened from a citation -----
export function LibrarySectionPage({ base }: { base: Base }) {
  const { id = "", sectionId = "0" } = useParams();
  const [data, setData] = useState<T.LibrarySection | null>(null);
  const [err, setErr] = useState<ApiProblem | null>(null);
  const sid = Number(sectionId);
  const load = () => { setData(null); setErr(null); lib.section(id, Number.isInteger(sid) && sid >= 0 ? sid : 0).then(setData, (e) => setErr(asProblem(e))); };
  useEffect(load, [id, sid]);
  const back = <p className="mb-2"><Link to={base} className="inline-flex min-h-11 items-center text-sm underline">← Library</Link></p>;
  if (err) return <>{back}<ProblemNotice problem={err} onRetry={load} /></>;
  if (!data) return <>{back}<p role="status" className="text-ink-2">Opening…</p></>;
  const { doc, section, headings } = data;
  return (
    <>
      {back}
      <PageHeader kicker={`Version ${doc.version}${doc.state === "superseded" ? " · replaced by a newer version" : doc.state === "draft" ? " · draft, not published" : ""}`} title={doc.title}>
        {!DEMO && <a className="inline-flex min-h-11 items-center underline" href={`/api/library/${encodeURIComponent(doc.id)}/file`}>Download the original</a>}
      </PageHeader>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_280px]">
        <Card as="article" className="min-w-0 p-5">
          <h2 className="text-lg font-bold">{section.heading}</h2>
          <div className="mt-3 whitespace-pre-wrap break-words leading-relaxed">{section.text}</div>
        </Card>
        <nav aria-label="Sections" className="h-fit">
          <h2 className="font-mono text-xs uppercase tracking-wider text-ink-2">Sections</h2>
          <ul className="mt-2 space-y-1">{headings.map((h) => (
            <li key={h.id}><Link to={`${base}/${encodeURIComponent(doc.id)}/${h.id}`} aria-current={h.id === section.id ? "page" : undefined}
              className={h.id === section.id ? "block min-h-11 py-2 font-semibold" : "block min-h-11 py-2 underline"}>{h.heading}</Link></li>
          ))}</ul>
        </nav>
      </div>
    </>
  );
}
