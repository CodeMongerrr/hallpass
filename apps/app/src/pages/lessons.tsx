// Lessons and class notes (plan decision 9): after a period ends, one tap says how it went; notes attach in the
// same step and reach the class. Doubts scheduled for that class can be marked addressed in the same tap.
// shortcut: demo data until Backend's lessons and notes API lands; real mode shows "not connected yet".
import { useState } from "react";
import { actions, useStore, type State } from "../lib/store";
import { DEMO, mockWrite, useMutation } from "../lib/api";
import { MISSING } from "../lib/remote";
import { minuteOf, toMin } from "../lib/tracker";
import type { Lesson, LessonStatus } from "../mocks/types";
import { Button, Card, Empty, Field, Input, NotYet, ProblemNotice, Tag, cx } from "../ui/kit";

const CHOICES: [LessonStatus, string][] = [["completed", "Completed"], ["partial", "Partly"], ["not_held", "Not held"]];
const LABEL: Record<LessonStatus, string> = { planned: "Not answered", completed: "Completed", partial: "Partly done", not_held: "Not held" };
const cls = (s: State, id: string) => s.classes.find((c) => c.id === id)?.name ?? "";

function LessonRow({ lesson }: { lesson: Lesson }) {
  const s = useStore();
  const [status, setStatus] = useState<LessonStatus | null>(null);
  const [topic, setTopic] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [tick, setTick] = useState<Record<string, boolean>>({});
  const [done, setDone] = useState("");
  const m = useMutation(mockWrite("POST /api/lessons/:id", actions.completeLesson));
  // Doubts the teacher promised to take "in the next lecture" for this class, due today or earlier.
  const due = s.doubts.filter((d) => d.classId === lesson.classId && d.state === "scheduled" && (d.scheduledFor ?? "") <= lesson.date);
  const label = `${lesson.start}–${lesson.end} · ${cls(s, lesson.classId)} ${lesson.subject ?? ""}`;
  if (lesson.status !== "planned") {
    return (
      <li className="flex flex-wrap items-center justify-between gap-2 py-3">
        <span className="tabular-nums"><strong>{label}</strong>{lesson.topic && <span className="block text-sm text-ink-2">{lesson.topic}</span>}</span>
        <span className="flex flex-wrap items-center gap-2"><Tag tone={lesson.status === "not_held" ? "pen" : "go"}>{LABEL[lesson.status]}</Tag>{lesson.notesName && <Tag>notes shared</Tag>}</span>
        {done && <p role="status" className="w-full text-sm font-semibold text-go">{done}</p>}
      </li>
    );
  }
  const save = async () => {
    const resolveDoubtIds = due.filter((d) => tick[d.id]).map((d) => d.id);
    if (await m.run(lesson.id, status!, { topic: topic.trim() || undefined, notesName: file?.name, resolveDoubtIds })) {
      setDone(`Saved.${file ? " Notes shared with the class and in My learning." : ""}${status !== "completed" && topic ? " The topic carries to the next lesson." : ""}${resolveDoubtIds.length ? ` ${resolveDoubtIds.length} doubt${resolveDoubtIds.length > 1 ? "s" : ""} marked addressed.` : ""}`);
    }
  };
  return (
    <li className="py-3">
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
              <legend className="text-sm font-semibold">Doubts you said you'd take in this lesson</legend>
              {due.map((d) => (
                <label key={d.id} className="flex min-h-11 items-center gap-2 text-sm">
                  <input type="checkbox" className="size-5 accent-ink" checked={!!tick[d.id]} onChange={(e) => setTick({ ...tick, [d.id]: e.target.checked })} />
                  {s.students.find((x) => x.id === d.studentId)?.name}{d.questionRef ? ` · ${d.questionRef}` : ""}: addressed
                </label>
              ))}
            </fieldset>
          )}
          {m.error && <ProblemNotice compact problem={m.error} />}
          <Button tone="bus" disabled={m.pending || (status !== "completed" && !topic.trim())} onClick={() => void save()}>{m.pending ? "Saving…" : "Save"}</Button>
        </div>
      )}
    </li>
  );
}

/** Teacher overview card: today's lessons that have ended and still need an answer. */
export function LessonCompletion() {
  const s = useStore();
  if (!DEMO) return <NotYet what="Lesson completion and notes" needs={MISSING.lessons} />;
  const me = s.me?.userId ?? "";
  const now = minuteOf(Date.now());
  const today = s.lessons.filter((l) => l.teacherId === me && l.date === s.lessons.reduce((d, x) => (x.date > d ? x.date : d), "")).sort((a, b) => a.start.localeCompare(b.start));
  // Outside school hours every period has ended; during the day only the finished ones are asked about.
  const ended = today.filter((l) => toMin(l.end) <= now || now > toMin("15:30"));
  const open = ended.filter((l) => l.status === "planned").length;
  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-extrabold">How did today's lessons go?</h2>
        {open > 0 && <Tag tone="pen">{open} to answer</Tag>}
      </div>
      {ended.length === 0 ? <p className="mt-2 text-ink-2">Nothing has ended yet today. Each lesson shows up here when its period ends.</p> : (
        <ol className="mt-2 divide-y divide-rule">{ended.map((l) => <LessonRow key={l.id} lesson={l} />)}</ol>
      )}
    </Card>
  );
}

/** Student My learning: notes their teachers shared, newest first. */
export function ClassNotes({ classId }: { classId: string }) {
  const s = useStore();
  if (!DEMO) return <NotYet what="Class notes" needs={MISSING.lessons} />;
  const notes = s.lessons.filter((l) => l.classId === classId && l.notesName).sort((a, b) => (b.sharedAt ?? 0) - (a.sharedAt ?? 0));
  if (notes.length === 0) return <Empty title="No notes shared yet">When your teacher shares notes after a lesson, they show up here.</Empty>;
  return (
    <ul className="divide-y divide-rule rounded-lg border-2 border-ink bg-white">
      {notes.map((l) => (
        <li key={l.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <span><span className="block text-sm text-ink-2">{new Date(`${l.date}T12:00:00Z`).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })} · {l.subject}</span><span className="block font-semibold">{l.topic ?? "Lesson notes"}</span></span>
          <span className="font-mono text-sm">{l.notesName}</span>
        </li>
      ))}
    </ul>
  );
}
