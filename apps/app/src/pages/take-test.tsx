// Taking a test (#83) on a phone with a patchy connection. The server owns the clock and the record; this page shows
// the server's deadline, saves each answer on its own, keeps answers not yet sent on this device (only this student's
// pending answers for this attempt, never keys) and sends them when the connection is back. After the end it shows the
// receipt: which answers the server has.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import { ApiProblem, DEMO, api, mockRequest } from "../lib/api";
import { useStore } from "../lib/store";
import { Button, Card, PageHeader, ProblemNotice, Tag, cx } from "../ui/kit";
import type * as T from "../../worker/api/types";

type Pending = Record<string, { value: string; rev: number }>;
type Local = { index: number; pending: Pending };
type Status = "saved" | "saving" | "waiting" | "empty";
const KEY = (user: string, attempt: string) => `hallpass.test.${user}.${attempt}`;
const readLocal = (k: string): Local => { try { return JSON.parse(localStorage.getItem(k) ?? "") as Local; } catch { return { index: 0, pending: {} }; } };
// Only the signed-in student's drafts stay on a shared phone: anything else under the prefix goes.
function tidy(user: string) {
  try { for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i)!; if (k.startsWith("hallpass.test.") && !k.startsWith(`hallpass.test.${user}.`)) localStorage.removeItem(k); } } catch { /* storage off: nothing kept */ }
}
const asProblem = (e: unknown) => (e instanceof ApiProblem ? e : new ApiProblem("Something went wrong.", 0, "internal"));
const fmt = (ms: number) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

// ----- API, with an in-memory test in demo mode -----
const DEMO_PAPER: T.StudentTest = { id: "demo_test", title: "Fractions check", durationMin: 10, totalMarks: 5, questions: [
  { id: "q1", type: "mcq", prompt: "What is 1/5 + 2/5?", marks: 1, options: ["3/5", "3/10", "2/5"] },
  { id: "q2", type: "true_false", prompt: "2/3 and 4/6 are equivalent fractions.", marks: 1 },
  { id: "q3", type: "fill", prompt: "With the same denominator, the fraction with the larger ____ is larger.", marks: 1 },
  { id: "q4", type: "short", prompt: "How do you add two fractions with different denominators?", marks: 2 },
] };
let demoAttempt: T.TestAttempt | null = null;
const demoRes = (): T.TestAttemptRes => ({ paper: DEMO_PAPER, attempt: demoAttempt && { ...demoAttempt, now: new Date().toISOString(), receipt: DEMO_PAPER.questions.map((q, i) => ({ questionId: q.id, number: i + 1, saved: !!demoAttempt!.answers[q.id]?.value.trim(), savedAt: demoAttempt!.answers[q.id]?.savedAt ?? null })) }, closesAt: new Date(Date.now() + 86_400_000).toISOString(), now: new Date().toISOString() });
const take = {
  get: (id: string) => (DEMO ? mockRequest(demoRes, 200) : api<T.TestAttemptRes>(`/api/tests/${encodeURIComponent(id)}/attempt`)),
  start: (id: string) => (DEMO ? mockRequest(() => { demoAttempt ??= { id: "att_demo", state: "in_progress", startedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 10 * 60_000).toISOString(), now: "", submittedAt: null, answers: {}, receipt: [] }; return demoRes(); }, 300)
    : api<T.TestAttemptRes>(`/api/tests/${encodeURIComponent(id)}/attempt/start`, { method: "POST", body: {} })),
  save: (id: string, qid: string, r: T.SaveAnswerReq) => (DEMO ? mockRequest((): T.SaveAnswerRes => { const at = new Date().toISOString(); demoAttempt!.answers[qid] = { ...r, savedAt: at }; return { questionId: qid, accepted: true, rev: r.rev, savedAt: at }; }, 250)
    : api<T.SaveAnswerRes>(`/api/tests/${encodeURIComponent(id)}/attempt/answers/${encodeURIComponent(qid)}`, { method: "PUT", body: r })),
  submit: (id: string, pending: Pending) => (DEMO ? mockRequest(() => { for (const [q, v] of Object.entries(pending)) demoAttempt!.answers[q] = { ...v, savedAt: new Date().toISOString() }; demoAttempt = { ...demoAttempt!, state: "submitted", submittedAt: new Date().toISOString() }; return demoRes(); }, 300)
    : api<T.TestAttemptRes>(`/api/tests/${encodeURIComponent(id)}/attempt/submit`, { method: "POST", body: { answers: pending } })),
};

export function TakeTest() {
  const { paperId = "" } = useParams();
  const user = useStore().me?.userId ?? "anon";
  const [res, setRes] = useState<T.TestAttemptRes | null>(null);
  const [err, setErr] = useState<ApiProblem | null>(null);
  const [skew, setSkew] = useState(0); // server time minus device time
  const adopt = useCallback((r: T.TestAttemptRes) => { setRes(r); setSkew(Date.parse(r.now) - Date.now()); setErr(null); }, []);
  const load = useCallback(() => take.get(paperId).then(adopt, (e) => setErr(asProblem(e))), [paperId, adopt]);
  useEffect(() => { tidy(user); void load(); }, [load, user]);
  const [starting, setStarting] = useState(false);
  if (err) return <><PageHeader title="Test" /><ProblemNotice problem={err.status === 404 ? { title: "This test isn't open to you. The link may have expired or the test was withdrawn." } : err} onRetry={() => void load()} /><BackLink /></>;
  if (!res) return <p role="status" className="text-ink-2">Opening the test…</p>;
  const { paper, attempt } = res;
  if (!attempt) return (
    <>
      <PageHeader kicker="Test" title={paper.title} />
      <Card className="space-y-3 p-5">
        <ul className="list-disc space-y-1 pl-5">
          <li>{paper.questions.length} questions, {paper.totalMarks} marks. You have <strong>{paper.durationMin} minutes</strong> from when you start.</li>
          <li>Open until {new Date(res.closesAt).toLocaleString()}. Starting late leaves you less time: it ends by then.</li>
          <li>Each answer saves as you go. If the connection drops, keep going: answers wait on this phone and send when you're back online.</li>
          <li>Reloading or opening it on another phone won't restart the clock.</li>
          <li>Press <strong>Submit</strong> when you're done. If time runs out, what the school has received is handed in.</li>
        </ul>
        <Button tone="go" disabled={starting} onClick={() => { setStarting(true); void take.start(paperId).then(adopt, (e) => setErr(asProblem(e))).finally(() => setStarting(false)); }}>{starting ? "Starting…" : "Start the test"}</Button>
      </Card>
    </>
  );
  if (attempt.state !== "in_progress") return <Receipt paper={paper} attempt={attempt} storageKey={KEY(user, attempt.id)} />;
  return <Runner key={attempt.id} paperId={paperId} paper={paper} attempt={attempt} skew={skew} storageKey={KEY(user, attempt.id)} onFinal={adopt} onReload={load} />;
}

const BackLink = () => <p className="mt-3"><Link to="/student/learning" className="inline-flex min-h-11 items-center underline">← My learning</Link></p>;

function Runner({ paperId, paper, attempt, skew, storageKey, onFinal, onReload }: { paperId: string; paper: T.StudentTest; attempt: T.TestAttempt; skew: number; storageKey: string; onFinal: (r: T.TestAttemptRes) => void; onReload: () => Promise<unknown> }) {
  const local = useRef<Local>(readLocal(storageKey));
  const server = useRef(attempt.answers);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(paper.questions.map((q) => [q.id, local.current.pending[q.id]?.value ?? attempt.answers[q.id]?.value ?? ""])));
  const [status, setStatus] = useState<Record<string, Status>>(() => Object.fromEntries(paper.questions.map((q) => [q.id, local.current.pending[q.id] ? "waiting" : attempt.answers[q.id]?.value.trim() ? "saved" : "empty"])));
  const [index, setIndex] = useState(Math.min(local.current.index ?? 0, paper.questions.length - 1));
  const [left, setLeft] = useState(Date.parse(attempt.deadlineAt) - (Date.now() + skew));
  const [notice, setNotice] = useState("");
  const [reviewing, setReviewing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<ApiProblem | null>(null);
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  // a reload (after a stale save, or time) brings the server's answers; questions still waiting on this phone keep theirs
  useEffect(() => {
    server.current = attempt.answers;
    const settled = paper.questions.filter((q) => !local.current.pending[q.id]);
    setValues((v) => ({ ...v, ...Object.fromEntries(settled.map((q) => [q.id, attempt.answers[q.id]?.value ?? ""])) }));
    setStatus((s) => ({ ...s, ...Object.fromEntries(settled.map((q) => [q.id, attempt.answers[q.id]?.value.trim() ? "saved" : "empty"])) }));
  }, [attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  const persist = () => { try { localStorage.setItem(storageKey, JSON.stringify(local.current)); } catch { /* storage off */ } };

  const send = useCallback(async (qid: string) => {
    const p = local.current.pending[qid];
    if (!p) return;
    setStatus((s) => ({ ...s, [qid]: "saving" }));
    try {
      const r = await take.save(paperId, qid, p);
      if (local.current.pending[qid]?.rev === p.rev) { delete local.current.pending[qid]; persist(); }
      if (r.reason === "closed") { await onReload(); return; }
      if (r.reason === "stale" && r.rev !== p.rev) { // another device saved something newer: show it, and number later edits above it
        server.current = { ...server.current, [qid]: { value: server.current[qid]?.value ?? "", rev: r.rev, savedAt: r.savedAt ?? "" } };
        setNotice("An answer was changed on another device. This page now shows the newest one.");
        await onReload();
        return;
      } // stale with our own rev: an earlier send of this same save got through, so it's saved
      server.current = { ...server.current, [qid]: { value: p.value, rev: r.rev, savedAt: r.savedAt ?? "" } };
      setStatus((s) => ({ ...s, [qid]: local.current.pending[qid] ? "waiting" : p.value.trim() ? "saved" : "empty" }));
    } catch {
      setStatus((s) => ({ ...s, [qid]: "waiting" })); // offline or slow: kept on this phone, sent again below
    }
  }, [paperId, onReload]); // eslint-disable-line react-hooks/exhaustive-deps
  const flush = useCallback(() => { for (const qid of Object.keys(local.current.pending)) void send(qid); }, [send]);
  // send what's waiting now, when the connection comes back, and every 15 seconds while anything waits
  useEffect(() => { flush(); const on = () => flush(); window.addEventListener("online", on); const t = setInterval(() => { if (Object.keys(local.current.pending).length) flush(); }, 15_000); return () => { window.removeEventListener("online", on); clearInterval(t); }; }, [flush]);
  // the server's clock; at zero, ask the server, which finalizes after its grace period
  useEffect(() => {
    const t = setInterval(() => {
      const ms = Date.parse(attempt.deadlineAt) - (Date.now() + skew);
      setLeft(ms);
      if (ms <= 0) { clearInterval(t); flush(); setTimeout(() => void onReload(), 35_000); }
    }, 1000);
    return () => clearInterval(t);
  }, [attempt.deadlineAt, skew, flush, onReload]);
  useEffect(() => { local.current.index = index; persist(); }, [index]); // eslint-disable-line react-hooks/exhaustive-deps

  const change = (qid: string, value: string) => {
    if (Date.parse(attempt.deadlineAt) - (Date.now() + skew) <= 0) return; // time's up: answers are locked here
    setValues((v) => ({ ...v, [qid]: value }));
    const rev = Math.max(local.current.pending[qid]?.rev ?? 0, server.current[qid]?.rev ?? 0) + 1;
    local.current.pending[qid] = { value, rev };
    persist();
    setStatus((s) => ({ ...s, [qid]: "waiting" }));
    clearTimeout(timers.current[qid]);
    timers.current[qid] = setTimeout(() => void send(qid), 700);
  };
  const submit = async () => {
    setSubmitting(true); setProblem(null);
    try {
      const r = await take.submit(paperId, local.current.pending);
      local.current.pending = {}; persist();
      onFinal(r);
    } catch (e) { setProblem(asProblem(e)); } finally { setSubmitting(false); }
  };

  const q = paper.questions[index]!;
  const unanswered = paper.questions.filter((x) => !values[x.id]?.trim());
  const waiting = Object.keys(local.current.pending).length;
  const mins = Math.ceil(left / 60_000);
  return (
    <>
      <PageHeader kicker="Test" title={paper.title} />
      <div className="sticky top-0 z-10 -mx-4 mb-4 flex flex-wrap items-center justify-between gap-2 border-b-2 border-ink bg-paper px-4 py-2">
        <p className="font-mono text-lg font-bold" aria-label={`Time left ${fmt(left)}`}>{left > 0 ? fmt(left) : "Time's up"}</p>
        <p className="text-sm">{waiting ? `${waiting} answer${waiting === 1 ? "" : "s"} waiting to send` : "All answers saved"}</p>
        {/* spoken at 5 and 1 minutes, not every second */}
        <span role="status" aria-live="polite" className="sr-only">{left > 0 && (mins === 5 || mins === 1) ? `${mins} minute${mins === 1 ? "" : "s"} left` : left <= 0 ? "Time is up" : ""}</span>
      </div>
      {notice && <p role="status" className="mb-3 rounded-md border-2 border-dashed border-ink/50 p-3 text-sm">{notice}</p>}
      {reviewing ? (
        <Card className="space-y-3 p-5">
          <h2 className="text-lg font-bold">Ready to submit?</h2>
          {unanswered.length ? <><p>{unanswered.length} question{unanswered.length === 1 ? " has" : "s have"} no answer:</p>
            <ul className="flex flex-wrap gap-2">{unanswered.map((x) => { const n = paper.questions.indexOf(x) + 1; return <li key={x.id}><Button tone="ghost" type="button" onClick={() => { setIndex(n - 1); setReviewing(false); }}>Go to question {n}</Button></li>; })}</ul></>
            : <p>Every question has an answer.</p>}
          {waiting > 0 && <p className="text-sm">{waiting} answer{waiting === 1 ? " hasn't" : "s haven't"} reached the school yet; submitting sends {waiting === 1 ? "it" : "them"}.</p>}
          {problem && <ProblemNotice compact problem={problem.status === 0 ? { title: "No connection. Your answers are kept on this phone; try Submit again when you're back online." } : problem} />}
          <div className="flex flex-wrap gap-2">
            <Button tone="go" disabled={submitting} onClick={() => void submit()}>{submitting ? "Submitting…" : "Submit the test"}</Button>
            <Button tone="ghost" type="button" onClick={() => setReviewing(false)}>Keep working</Button>
          </div>
        </Card>
      ) : (
        <>
          <Card as="article" className="space-y-4 p-5">
            <h2 className="text-lg font-bold">Question {index + 1} of {paper.questions.length} <span className="text-sm font-normal text-ink-2">· {q.marks} mark{q.marks === 1 ? "" : "s"}</span></h2>
            <p className="whitespace-pre-wrap text-lg leading-relaxed">{q.prompt}</p>
            <AnswerInput q={q} value={values[q.id] ?? ""} disabled={left <= 0} onChange={(v) => change(q.id, v)} />
            <p role="status" className="text-sm">{STATUS[status[q.id] ?? "empty"]}</p>
          </Card>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
            <Button tone="ghost" type="button" disabled={index === 0} onClick={() => setIndex(index - 1)}>← Previous</Button>
            {index < paper.questions.length - 1 ? <Button type="button" onClick={() => setIndex(index + 1)}>Next →</Button>
              : <Button tone="go" type="button" onClick={() => setReviewing(true)}>Review and submit</Button>}
          </div>
        </>
      )}
      <nav aria-label="Questions" className="mt-6">
        <h2 className="font-mono text-xs uppercase tracking-wider text-ink-2">Questions</h2>
        <ol className="mt-2 flex flex-wrap gap-2">{paper.questions.map((x, i) => (
          <li key={x.id}><button type="button" aria-current={i === index && !reviewing ? "step" : undefined} aria-label={`Question ${i + 1}: ${LABEL[status[x.id] ?? "empty"]}`}
            onClick={() => { setIndex(i); setReviewing(false); }}
            className={cx("min-h-11 min-w-11 rounded-md border-2 border-ink px-2 font-semibold", i === index && !reviewing && "ring-4 ring-bus", status[x.id] === "saved" ? "bg-go-soft" : status[x.id] === "empty" ? "bg-white" : "bg-pen-soft")}>{i + 1}</button></li>
        ))}</ol>
        {!reviewing && <Button className="mt-3" tone="ghost" type="button" onClick={() => setReviewing(true)}>Review and submit</Button>}
      </nav>
    </>
  );
}
const STATUS: Record<Status, string> = { saved: "Saved.", saving: "Saving…", waiting: "Not sent yet: kept on this phone and sent when you're online.", empty: "No answer yet." };
const LABEL: Record<Status, string> = { saved: "saved", saving: "saving", waiting: "not sent yet", empty: "no answer" };

function AnswerInput({ q, value, disabled, onChange }: { q: T.StudentTest["questions"][number]; value: string; disabled: boolean; onChange: (v: string) => void }) {
  const choice = (opts: [string, string][]) => (
    <fieldset className="space-y-2" disabled={disabled}><legend className="sr-only">Your answer</legend>
      {opts.map(([v, label]) => (
        <label key={v} className={cx("flex min-h-11 items-center gap-3 rounded-md border-2 p-3", value === v ? "border-ink bg-bus-soft" : "border-ink/30")}>
          <input type="radio" name={q.id} value={v} checked={value === v} onChange={() => onChange(v)} />{label}</label>
      ))}
    </fieldset>
  );
  const field = (el: ReactNode) => <label className="block"><span className="mb-1 block text-sm font-semibold">Your answer</span>{el}</label>;
  const cls = "w-full rounded-md border-2 border-ink bg-white p-3 text-lg";
  if (q.type === "mcq") return choice((q.options ?? []).map((o) => [o, o]));
  if (q.type === "true_false") return choice([["true", "True"], ["false", "False"]]);
  if (q.type === "fill") return field(<input className={cls} value={value} disabled={disabled} maxLength={500} onChange={(e) => onChange(e.target.value)} />);
  return field(<textarea className={cls} rows={q.type === "long" ? 8 : 4} value={value} disabled={disabled} maxLength={5000} onChange={(e) => onChange(e.target.value)} />);
}

function Receipt({ paper, attempt, storageKey }: { paper: T.StudentTest; attempt: T.TestAttempt; storageKey: string }) {
  useEffect(() => { try { localStorage.removeItem(storageKey); } catch { /* storage off */ } }, [storageKey]); // final: nothing left to send
  const got = attempt.receipt.filter((r) => r.saved).length;
  return (
    <>
      <PageHeader kicker="Test" title={paper.title} />
      <Card className="space-y-3 p-5">
        <p className="flex flex-wrap items-center gap-2 text-lg"><Tag tone="go">{attempt.state === "submitted" ? "Submitted" : "Time's up: handed in"}</Tag>
          {attempt.submittedAt && <span className="text-sm text-ink-2">{new Date(attempt.submittedAt).toLocaleString()}</span>}</p>
        <p>The school has {got} of {attempt.receipt.length} answers.</p>
        <ul className="space-y-1">{attempt.receipt.map((r) => (
          <li key={r.questionId} className="flex flex-wrap justify-between gap-2 border-b border-ink/10 py-1"><span>Question {r.number}</span>
            <span className={r.saved ? "" : "text-pen"}>{r.saved ? `Received ${r.savedAt ? new Date(r.savedAt).toLocaleTimeString() : ""}` : "No answer received"}</span></li>
        ))}</ul>
        <p className="text-sm text-ink-2">Your teacher marks it next. If an answer you gave is missing here, tell your teacher: they can see when each answer arrived.</p>
      </Card>
      <BackLink />
    </>
  );
}

export function TestLink({ assignmentId }: { assignmentId: string }) {
  if (!assignmentId.startsWith("asg_test_")) return null;
  return <Card className="bg-bus-soft p-5" as="div"><p className="mb-3">This is a timed test, taken here rather than handed in as a file.</p>
    <Link className="inline-flex min-h-11 items-center rounded-md border-2 border-ink bg-white px-4 font-semibold" to={`/student/test/${encodeURIComponent(assignmentId.slice("asg_test_".length))}`}>Open the test</Link></Card>;
}
