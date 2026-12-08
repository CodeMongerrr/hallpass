import { useId, useState } from "react";
import { Link } from "react-router";
import { gone, type Audience, type Group } from "../lib/audience";
import { Input, cx } from "./kit";

type Person = { id: string; classId: string; name: string; linked: boolean };

/** Searchable checklist of a class's students. Used by the picker and by Classes → Groups. */
export function StudentChecklist({ students, selected, onChange }: { students: Person[]; selected: string[]; onChange: (ids: string[]) => void }) {
  const [q, setQ] = useState("");
  const shown = students.filter((s) => s.name.toLowerCase().includes(q.trim().toLowerCase()));
  const byId = new Map(students.map((s) => [s.id, s]));
  const toggle = (id: string) => onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  return (
    <div className="space-y-2">
      {selected.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label="Chosen students">
          {selected.map((id) => (
            <li key={id}>
              <button type="button" onClick={() => toggle(id)} aria-label={`Remove ${byId.get(id)?.name ?? "student"}`}
                className="inline-flex min-h-9 items-center gap-1 rounded-full border-2 border-ink bg-bus-soft px-3 text-sm font-semibold hover:bg-pen-soft">
                {byId.get(id)?.name ?? "Student"} <span aria-hidden>×</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {students.length > 8 && <Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name" aria-label="Search students" />}
      <ul className="max-h-64 divide-y divide-rule overflow-y-auto rounded-md border-2 border-ink bg-white">
        {shown.map((s) => (
          <li key={s.id}>
            <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 hover:bg-paper">
              <input type="checkbox" className="size-5 accent-ink" checked={selected.includes(s.id)} onChange={() => toggle(s.id)} />
              <span className="flex-1">{s.name}</span>
              {!s.linked && <span className="text-xs text-ink-2">web only</span>}
            </label>
          </li>
        ))}
        {shown.length === 0 && <li className="px-3 py-3 text-sm text-ink-2">No one matches “{q}”.</li>}
      </ul>
    </div>
  );
}

/** Assign to: the whole class, named groups, or chosen students, with who it reaches. Shared with the brief review. */
export function AudiencePicker({ classId, students, groups, groupsAvailable, value, onChange, counts }: {
  classId: string; students: Person[]; groups: Group[]; groupsAvailable: boolean; value: Audience; onChange: (a: Audience) => void;
  counts: { recipients: number; chat: number; webOnly: number } | null;
}) {
  const name = useId();
  const roster = students.filter((s) => s.classId === classId);
  const left = gone(value, classId, students);
  const modes: [Audience["mode"], string][] = [["class", `Whole class (${roster.length})`], ["groups", "Groups"], ["students", "Chosen students"]];
  const pick = (m: Audience["mode"]) => onChange(m === "class" ? { mode: "class" } : m === "groups" ? { mode: "groups", groupIds: value.mode === "groups" ? value.groupIds : [] } : { mode: "students", studentIds: value.mode === "students" ? value.studentIds : [] });
  return (
    <fieldset className="space-y-3">
      <legend className="mb-1.5 text-sm font-semibold">Assign to</legend>
      <div className="flex flex-wrap gap-2">
        {modes.map(([m, label]) => (
          <label key={m} className={cx("inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-md border-2 border-ink px-3 font-semibold has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2", value.mode === m ? "bg-ink text-bus" : "bg-white hover:bg-paper")}>
            <input type="radio" className="sr-only" name={name} checked={value.mode === m} onChange={() => pick(m)} />{label}
          </label>
        ))}
      </div>
      {value.mode === "groups" && (
        !groupsAvailable ? <p className="text-sm text-ink-2">Groups are being switched on for your school. Pick students by name for now.</p>
        : groups.length === 0 ? <p className="text-sm text-ink-2">This class has no groups yet. <Link className="underline" to={`/teacher/classes/${classId}/groups`}>Make one in Classes → Groups</Link>.</p>
        : (
          <ul className="space-y-1">
            {groups.map((g) => (
              <li key={g.id}>
                <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 hover:bg-paper">
                  <input type="checkbox" className="size-5 accent-ink" checked={value.groupIds.includes(g.id)}
                    onChange={() => onChange({ mode: "groups", groupIds: value.groupIds.includes(g.id) ? value.groupIds.filter((x) => x !== g.id) : [...value.groupIds, g.id] })} />
                  <span className="flex-1 font-semibold">{g.name}</span>
                  <span className="text-sm text-ink-2">{g.studentIds.length} students</span>
                </label>
              </li>
            ))}
          </ul>
        )
      )}
      {value.mode === "students" && <StudentChecklist students={roster} selected={value.studentIds.filter((id) => !left.includes(id))} onChange={(studentIds) => onChange({ mode: "students", studentIds })} />}
      {left.length > 0 && <p role="status" className="text-sm text-pen">{left.length === 1 ? "1 student you chose has" : `${left.length} students you chose have`} left this class and won't get it.</p>}
      <p aria-live="polite" aria-busy={!counts} className={cx("rounded-md p-3 text-sm", counts?.recipients === 0 ? "bg-pen-soft font-semibold text-pen" : "bg-paper")}>
        {!counts ? "Counting who gets it…" : counts.recipients === 0 ? "No one is chosen yet." : <><strong>{counts.recipients} {counts.recipients === 1 ? "student" : "students"}</strong> · {counts.chat} in Telegram · {counts.webOnly} only on the web{value.mode !== "class" && ". Only they see it; classmates don't."}</>}
      </p>
    </fieldset>
  );
}
