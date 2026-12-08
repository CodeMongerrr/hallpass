import { useCallback, useEffect, useState } from "react";
import { ApiProblem, DEMO, api } from "./api";
import { getState } from "./store";
import type { Group } from "./audience";

// Demo: two groups per class, made from the first students, kept for the visit.
let demo: Group[] | null = null;
const demoGroups = () => demo ??= [...new Set(getState().students.map((s) => s.classId))].flatMap((classId) => { const list = getState().students.filter((s) => s.classId === classId); return [
  { id: `g_${classId}_help`, classId, name: "Needs extra help", studentIds: list.slice(0, 3).map((s) => s.id), inUse: 1 },
  { id: `g_${classId}_ext`, classId, name: "Extension", studentIds: list.slice(3, 6).map((s) => s.id), inUse: 0 },
]; });

/** A class's named groups. `available` is false until Backend serves the groups routes. */
export function useGroups(classId: string) {
  const [state, setState] = useState<{ groups: Group[]; available: boolean; loading: boolean; error: ApiProblem | null }>({ groups: [], available: true, loading: true, error: null });
  const load = useCallback(async (): Promise<Group[]> => {
    if (!classId) return [];
    if (DEMO) { const g = demoGroups().filter((x) => x.classId === classId); setState({ groups: g, available: true, loading: false, error: null }); return g; }
    try {
      const g = (await api<Omit<Group, "classId">[]>(`/api/classes/${encodeURIComponent(classId)}/groups`)).map((x) => ({ ...x, classId }));
      setState({ groups: g, available: true, loading: false, error: null });
      return g;
    } catch (e) {
      const p = e instanceof ApiProblem ? e : new ApiProblem("Couldn't load groups.", 0, "internal");
      setState({ groups: [], available: p.status !== 404, loading: false, error: p.status === 404 ? null : p });
      return [];
    }
  }, [classId]);
  useEffect(() => { setState((s) => ({ ...s, loading: true })); void load(); }, [load]);
  return { ...state, reload: load };
}

export async function saveGroup(classId: string, g: { id?: string; name: string; studentIds: string[] }) {
  if (DEMO) {
    const list = demoGroups();
    const old = g.id ? list.find((x) => x.id === g.id) : undefined;
    if (old) Object.assign(old, { name: g.name, studentIds: g.studentIds });
    else list.push({ id: `g_${Date.now()}`, classId, name: g.name, studentIds: g.studentIds, inUse: 0 });
    return;
  }
  if (g.id) await api(`/api/groups/${encodeURIComponent(g.id)}`, { method: "PUT", body: { name: g.name, studentIds: g.studentIds } });
  else await api(`/api/classes/${encodeURIComponent(classId)}/groups`, { method: "POST", body: { name: g.name, studentIds: g.studentIds } });
}
