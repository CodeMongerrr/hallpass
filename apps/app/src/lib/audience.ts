import type { Target } from "../../worker/api/types";

/** Who an assignment goes to. Shared by the new-assignment form and the brief review (#66). */
export type Audience = { mode: "class" } | { mode: "groups"; groupIds: string[] } | { mode: "students"; studentIds: string[] };
export type Group = { id: string; classId: string; name: string; studentIds: string[]; inUse: number };
type Person = { id: string; classId: string; linked: boolean };

/** Unique students the audience reaches, limited to the class (a moved student drops out). */
export function resolve(a: Audience, classId: string, students: Person[], groups: Group[]): string[] {
  const inClass = new Set(students.filter((s) => s.classId === classId).map((s) => s.id));
  const ids = a.mode === "class" ? [...inClass]
    : a.mode === "students" ? a.studentIds
    : groups.filter((g) => g.classId === classId && a.groupIds.includes(g.id)).flatMap((g) => g.studentIds);
  return [...new Set(ids)].filter((id) => inClass.has(id));
}

export function targets(a: Audience, classId: string): Target[] {
  return a.mode === "class" ? [{ kind: "class", id: classId }]
    : a.mode === "groups" ? a.groupIds.map((id) => ({ kind: "group", id }))
    : a.studentIds.map((id) => ({ kind: "student", id }));
}

/** Recipient count, and how many get the brief in chat versus only on the web. */
export function preview(ids: string[], students: Person[]) {
  const linked = new Set(students.filter((s) => s.linked).map((s) => s.id));
  const chat = ids.filter((id) => linked.has(id)).length;
  return { total: ids.length, chat, webOnly: ids.length - chat };
}

/** Selected students no longer in the class: shown to the teacher, then dropped. */
export function gone(a: Audience, classId: string, students: Person[]): string[] {
  if (a.mode !== "students") return [];
  const inClass = new Set(students.filter((s) => s.classId === classId).map((s) => s.id));
  return a.studentIds.filter((id) => !inClass.has(id));
}
