import { useCallback, useEffect, useState } from "react";
import { ApiProblem, DEMO, api } from "./api";
import { getState } from "./store";
import { preview, resolve, targets, type Audience, type Group } from "./audience";

type Person = { id: string; classId: string; linked: boolean };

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

export type Counts = { recipients: number; chat: number; webOnly: number; audienceHash?: string };

/** Who the audience reaches. Real mode asks the server (its hash is checked again on publish); demo counts here. */
export type AudiencePreview = { counts: Counts | null; loading: boolean; error: ApiProblem | null; refresh: () => Promise<Counts | null> };
export function useAudiencePreview(classId: string, a: Audience, students: Person[], groups: Group[]): AudiencePreview {
  const local = (): Counts => { const p = preview(resolve(a, classId, students, groups), students); return { recipients: p.total, chat: p.chat, webOnly: p.webOnly }; };
  const [server, setServer] = useState<{ key: string; counts: Counts | null; error: ApiProblem | null }>({ key: "", counts: null, error: null });
  const key = JSON.stringify([classId, targets(a, classId)]);
  const empty = a.mode !== "class" && (a.mode === "groups" ? a.groupIds : a.studentIds).length === 0;
  const fetchNow = useCallback(async () => {
    if (DEMO || !classId || empty) return null;
    try {
      const counts = await api<Counts>("/api/assignments/preview", { method: "POST", body: { classId, targets: targets(a, classId) } });
      setServer({ key, counts, error: null });
      return counts;
    } catch (e) {
      setServer({ key, counts: null, error: e instanceof ApiProblem ? e : new ApiProblem("Couldn't count the audience.", 0, "internal") });
      return null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, empty]);
  useEffect(() => { const t = setTimeout(() => void fetchNow(), 250); return () => clearTimeout(t); }, [fetchNow]);
  if (DEMO) return { counts: local(), loading: false, error: null, refresh: async () => local() };
  if (empty) return { counts: { recipients: 0, chat: 0, webOnly: 0 }, loading: false, error: null, refresh: async () => null };
  const fresh = server.key === key;
  return { counts: fresh ? server.counts : null, loading: !fresh, error: fresh ? server.error : null, refresh: fetchNow };
}
