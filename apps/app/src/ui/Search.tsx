// Staff search: people, classes and assignments the person can already open, from GET /api/search.
// "/" opens it from anywhere outside a text field; Esc closes it (native dialog).
import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { Role } from "@hallpass/core";
import type { SearchResult } from "../../worker/api/types";
import { ApiProblem, DEMO, api } from "../lib/api";
import { useStore } from "../lib/store";
import { Button, Drawer, Input, ProblemNotice } from "./kit";

const KIND = { class: "Classes", student: "Students", assignment: "Assignments", teacher: "Teachers" } as const;

/** Where each result opens, for this role; every target is a page the role already has. */
export function hrefFor(role: Role, r: SearchResult): string {
  if (role === "teacher") return r.kind === "assignment" ? `/teacher/work/${r.id}` : `/teacher/classes/${r.classId ?? ""}`;
  if (role === "coordinator") return r.kind === "teacher" ? "/coordinator/teachers" : "/coordinator/classes";
  return r.kind === "assignment" ? "/admin/academics" : "/admin/people";
}

export function StaffSearch() {
  const s = useStore(), me = s.me!;
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [res, setRes] = useState<{ q: string; items: SearchResult[]; error?: ApiProblem }>({ q: "", items: [] });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.key === "/" && !open && !(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable)) { e.preventDefault(); setOpen(true); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return setRes({ q: term, items: [] });
    if (DEMO) {
      const l = term.toLowerCase(), cls = (id: string) => s.classes.find((c) => c.id === id)?.name ?? null;
      return setRes({ q: term, items: [
        ...s.classes.filter((c) => c.name.toLowerCase().includes(l)).map((c) => ({ kind: "class" as const, id: c.id, title: c.name, detail: null, classId: c.id })),
        ...s.students.filter((x) => x.name.toLowerCase().includes(l)).slice(0, 5).map((x) => ({ kind: "student" as const, id: x.id, title: x.name, detail: cls(x.classId), classId: x.classId })),
        ...s.assignments.filter((a) => a.title.toLowerCase().includes(l)).slice(0, 5).map((a) => ({ kind: "assignment" as const, id: a.id, title: a.title, detail: cls(a.classId), classId: a.classId })),
      ] });
    }
    const t = setTimeout(() => void api<SearchResult[]>(`/api/search?q=${encodeURIComponent(term)}`).then((items) => setRes({ q: term, items }),
      (e) => setRes({ q: term, items: [], error: e instanceof ApiProblem ? e : new ApiProblem("Search didn't work.", 0, "internal") })), 200);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);
  const groups = (Object.keys(KIND) as SearchResult["kind"][]).map((k) => [k, res.items.filter((r) => r.kind === k)] as const).filter(([, list]) => list.length);
  return (
    <>
      <Button tone="ghost" className="min-h-11 px-3 py-1 text-sm shadow-none" aria-keyshortcuts="/" onClick={() => setOpen(true)}>Search<kbd className="ml-2 hidden rounded border border-ink/40 px-1 font-mono text-xs sm:inline">/</kbd></Button>
      {open && <Drawer open onClose={() => { setOpen(false); setQ(""); }} title="Search">
        <Input autoFocus type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="A student, class or assignment" aria-label="Search" maxLength={80} />
        <div aria-live="polite" className="mt-4">
          {res.error ? <ProblemNotice compact problem={res.error} />
            : q.trim().length < 2 ? <p className="text-sm text-ink-2">Type two or more letters. You only see people and work you can already open.</p>
            : groups.length === 0 ? <p className="text-sm text-ink-2">Nothing matches “{q.trim()}”.</p>
            : groups.map(([k, list]) => (
              <section key={k} className="mb-4">
                <h3 className="font-mono text-xs uppercase tracking-wider text-ink-2">{KIND[k]}</h3>
                <ul className="mt-1">{list.map((r) => (
                  <li key={`${r.kind}:${r.id}`}><Link to={hrefFor(me.role, r)} onClick={() => { setOpen(false); setQ(""); }} className="flex min-h-11 flex-col justify-center rounded px-2 py-1 hover:bg-bus-soft">
                    <span className="font-semibold">{r.title}</span>{r.detail && <span className="text-sm text-ink-2">{r.detail}</span>}
                  </Link></li>
                ))}</ul>
              </section>
            ))}
        </div>
      </Drawer>}
    </>
  );
}
