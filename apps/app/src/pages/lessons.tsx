// Lessons and class notes (plan decision 9): after a period ends, one tap says how it went; notes attach in the
// same step and reach the class. Doubts scheduled for that lesson can be marked addressed in the same tap.
// Real mode uses Backend's lessons API (be/lessons); demo mode the seeded school.
import { useState } from "react";
import { actions, useStore, write, type State } from "../lib/store";
import { DEMO, useMutation } from "../lib/api";
import { remote } from "../lib/remote";
import { schoolDate, schoolMinute, toMin } from "../lib/tracker";
import type { Lesson, LessonStatus } from "../mocks/types";
import { Button, Card, Empty, Field, Input, ProblemNotice, Tag, cx } from "../ui/kit";

type Answer = Exclude<LessonStatus, "planned">;
const CHOICES: [Answer, string][] = [["completed", "Completed"], ["partial", "Partly"], ["not_held", "Not held"]];
const LABEL: Record<LessonStatus, string> = { planned: "Not answered", completed: "Completed", partial: "Partly done", not_held: "Not held" };
const cls = (s: State, id: string) => s.classes.find((c) => c.id === id)?.name ?? "";

function LessonRow({ lesson }: { lesson: Lesson }) {
  const s = useStore();
  const [status, setStatus] = useState<Answer | null>(null);
  const [topic, setTopic] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [tick, setTick] = useState<Record<string, boolean>>({});
  const [done, setDone] = useState("");
  const m = useMutation(write(
    (k, r: Parameters<typeof actions.completeLesson>[1], f: File | null) => remote.completeLesson(k, lesson, r, f),
    (r: Parameters<typeof actions.completeLesson>[1], f: File | null) => actions.completeLesson(lesson.id, r, f ? { name: f.name, type: f.type } : undefined),
  ));
  // Only doubts the server scheduled for this lesson: never another subject's (review fix).
  const due = s.doubts.filter((d) => lesson.scheduledDoubtIds.includes(d.id) && d.state === "scheduled");
  const label = `${lesson.start}–${lesson.end} · ${cls(s, lesson.classId)} ${lesson.subject ?? ""}`;
  const save = async () => {
    const resolvedDoubtIds = status === "not_held" ? [] : due.filter((d) => tick[d.id]).map((d) => d.id);
    if (await m.run({ status: status!, topic: topic.trim() || undefined, resolvedDoubtIds }, file)) {
      setDone(`Saved.${file ? " Notes shared with the class and in My learning." : ""}${status !== "completed" && topic ? " The topic carries to the next lesson." : ""}${resolvedDoubtIds.length ? ` ${resolvedDoubtIds.length} doubt${resolvedDoubtIds.length > 1 ? "s" : ""} marked addressed.` : ""}`);
    }
  };
  return (
    <li className="py-3">
      {/* The confirmation stays in one live region whatever the row shows, so it is always announced. */}
      <p role="status" className="sr-only">{done}</p>
      {lesson.status !== "planned" ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="tabular-nums"><strong>{label}</strong>{lesson.topic && <span className="block text-sm text-ink-2">{lesson.topic}</span>}</span>
          <span className="flex flex-wrap items-center gap-2"><Tag tone={lesson.status === "not_held" ? "pen" : "go"}>{LABEL[lesson.status]}</Tag>{lesson.notesDocumentId && <Tag>notes shared</Tag>}</span>
          {done && <p aria-hidden className="w-full text-sm font-semibold text-go">{done}</p>}
        </div>
      ) : (
        <>
          <p className="tabular-nums font-semibold">{label}</p>
          <div role="group" aria-label={`How did ${label} go`} className="mt-2 grid grid-cols-3 gap-1 sm:w-96">
            {CHOICES.map(([k, l]) => (
              <button key={k} type="button" aria-pressed={status === k} onClick={() => setStatus(k)}
                className={cx("min-h-11 rounded-md border-2 border-ink px-2 text-sm font-semibold", status === k ? (k === "not_held" ? "bg-pen text-white" : "bg-go text-white") : "bg-white hover:bg-bus-soft")}>{l}</button>
            ))}
          </div>
          {status && (
            <div className="mt-3 space-y-3 rounded-md border-2 border-ink bg-paper p-3">
              <Field label={status === "completed" ? "What you covered (optional)" : "What's left for next time"}>
                <Input value={topic} onChange={(e) => setTopic(e.target.value)} maxLength={140} required={status !== "completed"} />
              </Field>
              {status !== "not_held" && (
                <label className="flex min-h-11 cursor-pointer flex-wrap items-center gap-2 rounded-md border-2 border-dashed border-ink bg-white p-3">
                  <span className="font-semibold">{file ? file.name : "Attach notes"}</span>
                  <span className="text-sm text-ink-2">{file ? "tap to change" : "PDF, photo of the board, or a voice note"}</span>
                  <input type="file" className="sr-only" accept=".pdf,image/*,audio/*" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
                </label>
              )}
              {due.length > 0 && status !== "not_held" && (
                <fieldset>
                  <legend className="text-sm font-semibold">Doubts scheduled for this lesson</legend>
                  {due.map((d) => (
                    <label key={d.id} className="flex min-h-11 items-center gap-2 text-sm">
                      <input type="checkbox" className="size-5 accent-ink" checked={!!tick[d.id]} onChange={(e) => setTick({ ...tick, [d.id]: e.target.checked })} />
                      {d.studentName}{d.questionRef ? ` · ${d.questionRef}` : ""}: addressed
                    </label>
                  ))}
                </fieldset>
              )}
              {due.length > 0 && status !== "not_held" && <p className="text-sm text-ink-2">Questions you don't tick stay open in your inbox.</p>}
              {due.length > 0 && status === "not_held" && <p className="text-sm text-ink-2">{due.length === 1 ? "The question planned for this lesson stays" : `All ${due.length} questions planned for this lesson stay`} open in your inbox for the next one.</p>}
              {m.error && <ProblemNotice compact problem={m.error} />}
              <Button tone="bus" loading={m.pending} disabled={status !== "completed" && !topic.trim()} onClick={() => void save()}>{m.pending ? "Saving…" : "Save"}</Button>
            </div>
          )}
        </>
      )}
    </li>
  );
}

/** Teacher overview card: today's periods that have ended, answered or not. */
export function LessonCompletion() {
  const s = useStore();
  const me = s.me?.userId ?? "";
  const tz = s.school.timezone;
  const today = DEMO ? s.lessons.reduce((d, x) => (x.date > d ? x.date : d), "") : schoolDate(tz);
  const now = schoolMinute(tz);
  // Every slot the teacher had today, matched to its lesson if one exists (the server creates it on first answer).
  const rows: Lesson[] = s.timetable.filter((t) => t.teacherId === me).map((t) =>
    s.lessons.find((l) => l.slotId === t.id && l.date === today) ?? { id: `slot_${t.id}`, classId: t.classId ?? "", slotId: t.id, date: today, teacherId: me, start: t.start, end: t.end, subject: t.subject ?? null, status: "planned" as const, topic: null, notesDocumentId: null, answeredAt: null, scheduledDoubtIds: [] },
  ).sort((a, b) => a.start.localeCompare(b.start));
  const dutyEnd = s.school.dutyEnd ? toMin(s.school.dutyEnd) : toMin("15:30");
  const ended = rows.filter((l) => toMin(l.end) <= now || now > dutyEnd);
  const open = ended.filter((l) => l.status === "planned").length;
  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-extrabold">How did today's lessons go?</h2>
        {open > 0 && <Tag tone="pen">{open} to answer</Tag>}
      </div>
      {ended.length === 0 ? <p className="mt-2 text-ink-2">Nothing has ended yet today. Each lesson shows up here when its period ends.</p> : (
        <ol className="mt-2 divide-y divide-rule">{ended.map((l) => <LessonRow key={l.slotId} lesson={l} />)}</ol>
      )}
    </Card>
  );
}

/** Student My learning: notes their teachers shared, newest first. */
export function ClassNotes() {
  const s = useStore();
  const notes = [...s.classNotes].sort((a, b) => b.date.localeCompare(a.date));
  if (notes.length === 0) return <Empty title="No notes shared yet">When your teacher shares notes after a lesson, they show up here.</Empty>;
  return (
    <ul className="divide-y divide-rule rounded-lg border-2 border-ink bg-white">
      {notes.map((n) => (
        <li key={n.documentId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <span><span className="block text-sm text-ink-2">{new Date(`${n.date}T12:00:00Z`).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })} · {n.subject}</span><span className="block font-semibold">{n.topic ?? "Lesson notes"}</span></span>
          {DEMO ? <span className="font-mono text-sm">{n.fileKey.split("/").pop()}</span> : <a className="inline-flex min-h-11 items-center font-semibold underline" href={`/api/files/${encodeURIComponent(n.fileKey)}`}>Download</a>}
        </li>
      ))}
    </ul>
  );
}
