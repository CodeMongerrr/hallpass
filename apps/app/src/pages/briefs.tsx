// Teacher brief flow (#66): start from a file or pasted text, review what was read, answer open questions,
// choose recipients and publish once. The server keeps the workflow (worker/api briefs); this is its screens.
import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { actions, useStore, type State } from "../lib/store";
import { ApiProblem, api, useMutation } from "../lib/api";
import { targets, type Audience } from "../lib/audience";
import { useAudiencePreview, useGroups } from "../lib/groups";
import { AudiencePicker } from "../ui/AudiencePicker";
import { Button, Card, Empty, Field, Input, PageHeader, ProblemNotice, Select, Tag, Textarea, cx, plural } from "../ui/kit";
import type * as T from "../../worker/api/types";

type Brief = T.Brief & { source?: string | null };
const meId = (s: State) => s.me?.userId ?? "";
const myClasses = (s: State) => s.classes.filter((c) => c.teacherIds.includes(meId(s)));

const STATE_LABEL: Record<T.BriefState, [string, "plain" | "pen" | "go" | "bus" | "sky"]> = {
  reading: ["Reading", "sky"], needs_input: ["Needs your input", "pen"], ready: ["Ready to review", "bus"],
  published: ["Published", "go"], failed: ["Couldn't read", "pen"], rejected: ["Discarded", "plain"], expired: ["Expired", "plain"],
};
export const ACCEPT = ".pdf,.docx,.jpg,.jpeg,.png,.webp,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,image/jpeg,image/png,image/webp";
const MAX_MB = 20;
// A sample with no deadline, so a teacher can see the flow ask a question before anything reaches students.
const SAMPLE = "Fractions worksheet\nClass 7-B, Maths\n\nSolve questions 1 to 10 on page 42. Show your working for each answer.";

// ----- time in the school's zone -----
const parts = (tz: string, ms: number) => Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
  .formatToParts(ms).map((x) => [x.type, x.value])) as Record<string, string>;
const offsetMin = (tz: string, ms: number) => { const p = parts(tz, ms); return (Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!) - Math.floor(ms / 60_000) * 60_000) / 60_000; };
/** "2026-12-12T17:00" in the school's zone -> "2026-12-12T17:00:00+05:30". */
export function zonedIso(local: string, tz: string) {
  const guess = Date.parse(`${local}:00Z`);
  const off = offsetMin(tz, guess - offsetMin(tz, guess) * 60_000);
  const sign = off < 0 ? "-" : "+", a = Math.abs(off);
  return `${local}:00${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}
/** An ISO time shown as the school's wall clock for a datetime-local input. */
export function zonedLocal(iso: string, tz: string) { const p = parts(tz, Date.parse(iso)); return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`; }
const sayDue = (iso: string, tz: string) => `${new Intl.DateTimeFormat("en-IN", { timeZone: tz, weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit" }).format(Date.parse(iso))} (${tz.replace("_", " ")} time)`;

const briefs = {
  list: () => api<Brief[]>("/api/briefs"),
  get: (id: string) => api<Brief>(`/api/briefs/${id}`),
  read: (key: string, id: string) => api<Brief>(`/api/briefs/${id}/read`, { method: "POST", idemKey: key, body: {} }),
  update: (key: string, id: string, version: number, values: T.UpdateBriefReq["values"]) => api<Brief>(`/api/briefs/${id}`, { method: "PATCH", idemKey: key, body: { version, values } }),
  approve: (key: string, id: string, body: T.ApproveBriefReq) => api<T.ApproveBriefRes>(`/api/briefs/${id}/approve`, { method: "POST", idemKey: key, body }),
  reject: (key: string, id: string) => api<Brief>(`/api/briefs/${id}/reject`, { method: "POST", idemKey: key, body: {} }),
  async start(key: string, classId: string, src: { file?: File | null; text?: string }) {
    let documentId: string | undefined;
    if (src.file) {
      const form = new FormData();
      form.append("file", src.file);
      documentId = (await api<T.Document>(`/api/classes/${classId}/documents`, { method: "POST", idemKey: `${key}:file`, body: form })).id;
    }
    return api<Brief>("/api/briefs", { method: "POST", idemKey: key, body: documentId ? { classId, documentId } : { classId, text: src.text } });
  },
};

/** "Start from a brief" on New assignment. */
export function BriefStart({ classId: initial }: { classId?: string }) {
  const s = useStore(), nav = useNavigate();
  const classes = myClasses(s);
  const [classId, setClassId] = useState(initial && classes.some((c) => c.id === initial) ? initial : classes[0]?.id ?? "");
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState("");
  const [tooBig, setTooBig] = useState(false);
  const m = useMutation(async (key: string) => { const b = await briefs.start(key, classId, file ? { file } : { text }); nav(`/teacher/work/review/${b.id}`); });
  if (!classes.length) return <Empty title="No class yet">You can start from a brief once you teach a class.</Empty>;
  return (
    <form className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_320px]" onSubmit={(e) => { e.preventDefault(); void m.run(); }}>
      <Card className="space-y-4 p-5">
        <Field label="Class"><Select value={classId} onChange={(e) => setClassId(e.target.value)}>{classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>
        <Field label="Upload the brief" hint={`PDF, Word (.docx) or a photo (JPG, PNG, WebP), up to ${MAX_MB} MB.`}>
          <Input type="file" accept={ACCEPT} onChange={(e) => { const f = e.target.files?.[0] ?? null; setTooBig(!!f && f.size > MAX_MB * 1024 * 1024); setFile(f); }} />
        </Field>
        {tooBig && <p role="alert" className="text-sm font-semibold text-pen">That file is over {MAX_MB} MB. Use a smaller scan, or paste the text instead.</p>}
        <Field label="Or paste the brief" hint={<>No file? Paste the text. <button type="button" className="underline" onClick={() => { setFile(null); setText(SAMPLE); }}>Try a sample brief</button> (it has no due date, so you see a question).</>}>
          <Textarea rows={6} value={text} disabled={!!file} onChange={(e) => setText(e.target.value)} />
        </Field>
      </Card>
      <div className="space-y-4">
        <Card className="bg-bus-soft p-5" as="div">
          <h2 className="font-mono text-xs uppercase tracking-wider text-ink-2">What happens next</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
            <li>I read the brief and fill in the assignment, showing where each part came from.</li>
            <li>Anything unclear, such as a missing date, becomes a question for you.</li>
            <li>Nothing reaches students until you approve it. It stays in Briefs to review until then.</li>
          </ul>
        </Card>
        {m.error && <ProblemNotice compact problem={m.error} />}
        <Button className="w-full" tone="bus" loading={m.pending} disabled={tooBig || (!file && !text.trim()) || !classId}>{m.pending ? "Uploading…" : "Read the brief"}</Button>
      </div>
    </form>
  );
}

/** Briefs to review: every upload stays here until it is published, discarded or expires. */
export function BriefList() {
  const [list, setList] = useState<Brief[] | null>(null);
  const [err, setErr] = useState<ApiProblem | null>(null);
  const load = () => briefs.list().then(setList, (e) => setErr(e instanceof ApiProblem ? e : new ApiProblem("Couldn't load briefs.", 0, "internal")));
  useEffect(() => { void load(); }, []);
  if (err) return <ProblemNotice problem={err} onRetry={() => { setErr(null); void load(); }} />;
  if (!list) return <p role="status" className="text-ink-2">Loading briefs…</p>;
  if (!list.length) return <Empty title="Nothing to review">Start from a brief on <Link className="underline" to="/teacher/work/new?from=brief">New assignment</Link>.</Empty>;
  return (
    <ul className="space-y-3">
      {list.map((b) => {
        const [label, tone] = STATE_LABEL[b.state];
        const title = (b.fields.title.value ?? b.fields.title.suggested) as string | null;
        const open = b.state === "needs_input" ? b.questions.filter((q) => !q.answered).length : 0;
        return (
          <li key={b.id}><Link to={`/teacher/work/review/${b.id}`} className="flex items-center justify-between gap-3 rounded-lg border-2 border-ink bg-white p-4 shadow-slip-sm hover:bg-bus-soft">
            <span><span className="block font-semibold">{title || (b.hasPastedText ? "Pasted brief" : "Uploaded brief")}</span>
              <span className="text-sm text-ink-2">{new Date(b.updatedAt).toLocaleString()}{open ? ` · ${open} question${open > 1 ? "s" : ""}` : ""}</span></span>
            <Tag tone={tone}>{label}</Tag>
          </Link></li>
        );
      })}
    </ul>
  );
}

/** Wrap each field's source quote in a <mark> inside the brief's text. */
function Excerpt({ text, fields, active }: { text: string; fields: Brief["fields"]; active?: string }) {
  const marks = Object.entries(fields).filter(([, f]) => f.sourceQuote).map(([k, f]) => ({ k, q: f.sourceQuote!, i: text.indexOf(f.sourceQuote!) })).filter((m) => m.i >= 0).sort((a, b) => a.i - b.i);
  const out: ReactNode[] = [];
  let pos = 0;
  for (const m of marks) {
    if (m.i < pos) continue;
    out.push(text.slice(pos, m.i), <mark key={m.k} id={`q-${m.k}`} className="quote" data-active={active === m.k}>{m.q}</mark>);
    pos = m.i + m.q.length;
  }
  out.push(text.slice(pos));
  return <div className="whitespace-pre-wrap font-mono text-sm leading-relaxed">{out}</div>;
}

const LABEL: Record<T.BriefField, string> = { title: "Title", subject: "Subject", dueAt: "Due", instructions: "What students should do" };

/** Review one brief: the source beside editable fields on a wide screen, open questions first on a phone. */
export function BriefReview() {
  const { id = "" } = useParams();
  const s = useStore(), nav = useNavigate();
  const [b, setB] = useState<Brief | null>(null);
  const [err, setErr] = useState<ApiProblem | null>(null);
  const [active, setActive] = useState<string>();
  const [draft, setDraft] = useState<Partial<Record<T.BriefField, string>>>({});
  const [audience, setAudience] = useState<Audience>({ mode: "class" });
  const [stale, setStale] = useState("");
  const get = () => briefs.get(id).then((x) => { setB(x); setErr(null); }, (e) => setErr(e instanceof ApiProblem ? e : new ApiProblem("Couldn't load this brief.", 0, "internal")));
  useEffect(() => { void get(); }, [id]);
  // Reading runs on the server; look again every two seconds until it settles.
  useEffect(() => { if (b?.state !== "reading") return; const t = setTimeout(() => void get(), 2000); return () => clearTimeout(t); }, [b]);
  const classId = b?.classId ?? "";
  const grp = useGroups(classId);
  const pv = useAudiencePreview(classId, audience, s.students, grp.groups);
  // Writes return the brief without its source text; keep the one already loaded.
  const keep = (x: Brief) => setB((o) => ({ ...x, source: x.source ?? o?.source }));
  const save = useMutation(async (key: string, values: Partial<Record<T.BriefField, string>>, version: number) => { keep(await briefs.update(key, id, version, values)); setDraft({}); });
  const reread = useMutation(async (key: string) => keep(await briefs.read(key, id)));
  const discard = useMutation(async (key: string) => keep(await briefs.reject(key, id)));
  const approve = useMutation(async (key: string, payload: T.ApproveBriefReq) => {
    const r = await briefs.approve(key, id, payload);
    await actions.load(); // the assignment page reads the store, which doesn't have the new one yet
    nav(`/teacher/work/${r.assignment.id}`);
  });
  useEffect(() => {
    if (approve.error?.code !== "audience_changed") return;
    void pv.refresh().then((now) => setStale(`A group changed since you looked: it now reaches ${now?.recipients ?? "a different number of"} students. Check the list, then publish again.`));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approve.error]);

  if (err) return <ProblemNotice problem={err} onRetry={() => void get()} />;
  if (!b) return <p role="status" className="text-ink-2">Loading the brief…</p>;
  const tz = b.timezone;
  const value = (f: T.BriefField) => (draft[f] ?? (b.fields[f].value as string | null) ?? (b.fields[f].suggested as string | null) ?? "");
  const due = value("dueAt");
  const open = b.questions.filter((q) => !q.answered);
  const editing = b.state === "needs_input" || b.state === "ready";
  const dirty = Object.keys(draft).length > 0;
  const back = <p className="mb-2"><Link to="/teacher/work/briefs" className="inline-flex min-h-11 items-center text-sm underline">← Briefs to review</Link></p>;
  const manual = `/teacher/work/new?classId=${encodeURIComponent(classId)}&title=${encodeURIComponent(value("title"))}&instructions=${encodeURIComponent(value("instructions"))}${due ? `&dueAt=${encodeURIComponent(due)}` : ""}`;
  const [label, tone] = STATE_LABEL[b.state];

  if (b.state === "reading") return <>{back}<PageHeader title="Reading the brief" /><p role="status" className="text-ink-2">This takes a few seconds. You can leave this page; it stays in Briefs to review.</p></>;
  if (b.state === "failed") return (
    <>{back}<PageHeader title="I couldn't read this brief" />
      <Card className="space-y-3 p-5">
        <p>{b.failure === "unreadable" ? "The file couldn't be read. It may be a blurry photo or a protected document." : "Something went wrong on our side while reading it. Your brief is saved."}</p>
        <div className="flex flex-wrap gap-2">
          <Button tone="bus" loading={reread.pending} onClick={() => void reread.run()}>{reread.pending ? "Trying again…" : "Try again"}</Button>
          <Link to={`/teacher/work/new?from=brief&classId=${encodeURIComponent(classId)}`} className="inline-flex min-h-11 items-center rounded-md border-2 border-ink px-4 font-semibold">Replace the file</Link>
          <Link to={manual} className="inline-flex min-h-11 items-center rounded-md border-2 border-ink px-4 font-semibold">Use the manual editor</Link>
        </div>
        {reread.error && <ProblemNotice compact problem={reread.error} />}
      </Card>
    </>
  );

  return (
    <>
      {back}
      <PageHeader kicker={s.classes.find((c) => c.id === classId)?.name} title="Check what I read"><Tag tone={tone}>{label}</Tag></PageHeader>
      {(b.state === "rejected" || b.state === "expired") && <p role="status" className="mb-4 rounded-md border-2 border-ink bg-paper p-3 font-semibold">{b.state === "rejected" ? "Discarded. Nothing was sent." : "This brief waited too long and can no longer be published. Start it again from New assignment."}</p>}
      {b.state === "published" && <p role="status" className="mb-4 rounded-md border-2 border-go bg-go-soft p-3 font-semibold text-go">Published. <Link className="underline" to={`/teacher/work/${b.assignmentId}`}>Open the assignment</Link> to follow delivery.</p>}
      {b.warnings.length > 0 && <div role="note" className="mb-4 rounded-md border-2 border-pen bg-pen-soft p-3 text-sm"><p className="font-semibold">The brief contains text that reads like an instruction. I ignored it:</p><ul className="mt-1 list-disc pl-5">{b.warnings.map((w, i) => <li key={i}>“{w}”</li>)}</ul></div>}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card className="order-2 p-5 lg:order-1 lg:sticky lg:top-16 lg:max-h-[80vh] lg:overflow-auto">
          <h2 className="mb-3 font-mono text-xs uppercase tracking-wider text-ink-2">Original</h2>
          {b.source ? <Excerpt text={b.source} fields={b.fields} active={active} /> : <p className="text-sm text-ink-2">The original text isn't available.</p>}
        </Card>
        <div className="order-1 space-y-6 lg:order-2">
          {open.length > 0 && (
            <Card className="border-pen p-5">
              <h2 className="text-lg font-extrabold">I need you to decide</h2>
              <ul className="mt-2 space-y-2">{open.map((q, i) => <li key={i}><p className="font-semibold">{q.question}</p>{q.quote && <p className="text-sm text-ink-2">The brief says: “{q.quote}”</p>}<p className="text-sm">Answer it in {LABEL[q.field as T.BriefField] ?? q.field} below{value(q.field as T.BriefField) ? <>, or <button type="button" className="underline" disabled={!editing} onClick={() => setDraft({ ...draft, [q.field]: value(q.field as T.BriefField) })}>keep what I read</button> and save</> : ""}.</p></li>)}</ul>
            </Card>
          )}
          <Card className="space-y-3 p-5">
            <h2 className="text-lg font-extrabold">Assignment</h2>
            {(["title", "subject", "instructions"] as const).map((f) => (
              <div key={f} onFocus={() => { setActive(f); document.getElementById(`q-${f}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }}>
                <Field label={LABEL[f]} hint={b.fields[f].sourceQuote ? <>From: “{b.fields[f].sourceQuote}”</> : undefined}>
                  {f === "instructions"
                    ? <Textarea rows={4} disabled={!editing} value={value(f)} onChange={(e) => setDraft({ ...draft, [f]: e.target.value })} />
                    : <Input disabled={!editing} value={value(f)} onChange={(e) => setDraft({ ...draft, [f]: e.target.value })} />}
                </Field>
              </div>
            ))}
            <Field label={`Due (${tz.replace("_", " ")} time)`} hint={b.fields.dueAt.sourceQuote ? <>From: “{b.fields.dueAt.sourceQuote}”</> : undefined}>
              <Input type="datetime-local" disabled={!editing} value={due ? zonedLocal(due, tz) : ""} onChange={(e) => setDraft({ ...draft, dueAt: e.target.value ? zonedIso(e.target.value, tz) : "" })} />
            </Field>
            {editing && <Button tone="ghost" loading={save.pending} disabled={!dirty || approve.pending || discard.pending} onClick={() => void save.run(draft, b.version)}>{save.pending ? "Saving…" : "Save changes"}</Button>}
            {save.error && <ProblemNotice compact problem={save.error} />}
          </Card>
          {editing && (
            <Card className="space-y-4 p-5">
              <h2 className="text-lg font-extrabold">Who gets it</h2>
              <AudiencePicker classId={classId} students={s.students} groups={grp.groups} groupsAvailable={grp.available} value={audience} onChange={(a) => { setAudience(a); setStale(""); }} counts={pv.counts} />
              {stale && <p role="alert" className="rounded-md bg-pen-soft p-3 text-sm font-semibold text-pen">{stale}</p>}
              {due && !open.length && <p className={cx("rounded-md border-2 p-3", "border-ink bg-bus-soft")}><span className="font-semibold">Due:</span> {sayDue(due, tz)}</p>}
              {approve.error && approve.error.code !== "audience_changed" && <ProblemNotice compact problem={approve.error} />}
              {discard.error && <ProblemNotice compact problem={discard.error} />}
              <div className="flex flex-wrap gap-2">
                <Button tone="go" loading={approve.pending} disabled={open.length > 0 || dirty || discard.pending || !pv.counts?.recipients} onClick={() => void approve.run({ version: b.version, targets: targets(audience, classId), audienceHash: pv.counts?.audienceHash })}>
                  {open.length ? `Answer ${open.length} question${open.length > 1 ? "s" : ""} first` : dirty ? "Save your changes first" : approve.pending ? "Publishing…" : `Publish to ${plural(pv.counts?.recipients ?? 0, "student")}`}
                </Button>
                <Button tone="ghost" loading={discard.pending} disabled={approve.pending} onClick={() => void discard.run()}>{discard.pending ? "Discarding…" : "Discard"}</Button>
              </div>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
