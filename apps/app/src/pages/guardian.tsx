import { useEffect, useState } from "react";
import { Link } from "react-router";
import { actions, useStore } from "../lib/store";
import { DEMO, api, mockWrite, useMutation } from "../lib/api";
import { LANGS, OFFERED, dueInWords, isLang, t, type Lang } from "../lib/translate";
import { MISSING } from "../lib/remote";

import { Button, Card, Empty, Field, PageHeader, ProblemNotice, Select, Input, cx, fmtDue } from "../ui/kit";
import type { WorkState } from "../mocks/types";
import type { TranslationsRes } from "../../worker/api/types";



// shortcut: only the digest heading is translated here; the real digest is translated server-side at send time.
const HEADING: Record<string, (n: string) => string> = {
  en: (n) => `This week for ${n}`, hi: (n) => `${n} का यह सप्ताह`, kn: (n) => `${n} ಅವರ ಈ ವಾರ`, ta: (n) => `${n} இந்த வாரம்`, mr: (n) => `${n} चा हा आठवडा`, bn: (n) => `${n}-এর এই সপ্তাহ`,
};

/** Home: one line per child. Children: each child in full. Updates: the weekly note and its settings. */
export function GuardianHome({ view = "home" }: { view?: "home" | "children" | "updates" }) {
  const s = useStore();
  const me = s.me!;
  // Real mode has no guardian profile endpoint yet: build one from /api/me with the default digest settings.
  const g = s.guardians.find((x) => x.id === me.userId) ?? s.guardians[0] ?? { id: me.userId, name: me.name, phone: "", locale: me.locale, digestTime: "19:30", quiet: false, childIds: me.childIds ?? [] };
  const kids = s.students.filter((st) => g.childIds.includes(st.id));
  const [draft, setDraft] = useState({ locale: g.locale, digestTime: g.digestTime, quiet: g.quiet });
  const [saved, setSaved] = useState(false);
  const m = useMutation(mockWrite("PATCH /api/me/digest", actions.updateGuardian));
  const dirty = draft.locale !== g.locale || draft.digestTime !== g.digestTime || draft.quiet !== g.quiet;
  const edit = (patch: Partial<typeof draft>) => { setDraft({ ...draft, ...patch }); setSaved(false); };
  // Translate: values only (status words, dates, summaries); headings, labels and navigation stay in English.
  const [lang, setLang] = useState<Lang>(() => { const kept = localStorage.getItem("hallpass.locale") ?? ""; return isLang(kept) ? kept : isLang(me.locale) ? me.locale : "en"; });
  const [deviceOnly, setDeviceOnly] = useState(false);
  const pick = async (l: Lang) => {
    setLang(l);
    localStorage.setItem("hallpass.locale", l);
    // Remembered per parent in users.locale; until the server accepts it, this device keeps the choice.
    if (!DEMO) setDeviceOnly(!(await api("/api/me", { method: "PATCH", body: { locale: l } }).then(() => true, () => false)));
  };
  // Assignment titles come from Backend's cached translations, by reference; English shows until they arrive.
  const ids = view === "children" ? [...new Set(s.workItems.filter((w) => g.childIds.includes(w.studentId)).map((w) => w.assignmentId))] : [];
  const idKey = ids.join(",");
  const [titles, setTitles] = useState<TranslationsRes>({});
  useEffect(() => {
    setTitles({});
    if (DEMO || lang === "en" || !ids.length) return;
    let live = true;
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50)); // the API takes 50 refs a call
    void Promise.all(chunks.map((c) => api<TranslationsRes>("/api/translations", { method: "POST", body: { locale: lang, refs: c.map((id) => ({ kind: "assignment", id })) } })))
      .then((rs) => { if (live) setTitles(Object.assign({}, ...rs)); }, () => {});
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lang, idKey]);
  const translate = (
    <label className="inline-flex items-center gap-2 text-sm font-semibold">
      Translate
      <select className="rounded-md border-2 border-ink bg-white px-2 py-2" value={lang} onChange={(e) => void pick(e.target.value as Lang)}>
        {OFFERED.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
      </select>
    </label>
  );
  const note = lang !== "en" && (
    <p className="mb-4 text-sm text-ink-2">
      Status words, dates and assignment titles are translated. Teacher notes stay in English.
      {deviceOnly && " Your choice is saved on this device for now."}
    </p>
  );
  return (
    <>
      {view === "home" && <PageHeader kicker="Only your own children are shown here" title={`Hello, ${g.name.split(" ")[0]}`}>{translate}</PageHeader>}
      {view === "children" && <PageHeader kicker="Only your own children are shown here" title="Children">{translate}</PageHeader>}
      {view === "updates" && <PageHeader title="Updates">{translate}</PageHeader>}
      {note}
      {view !== "updates" && kids.length === 0 && <Empty title="No child linked yet">Enter the code from your child's school on the <a className="underline" href="/join">join page</a>, or send it to @hallpass_aibot in Telegram.</Empty>}
      {view === "home" && kids.length > 0 && (
        <ul className="space-y-3">
          {kids.map((k) => {
            const items = s.workItems.filter((w) => w.studentId === k.id).map((w) => ({ w, a: s.assignments.find((a) => a.id === w.assignmentId)! }));
            const late = items.filter(({ w, a }) => a.dueAt < Date.now() && w.state !== "completed" && w.state !== "submitted").length;
            const first = k.name.split(" ")[0];
            return (
              <li key={k.id}>
                <Link to="/guardian/children" className={cx("block rounded-lg border-2 border-ink p-5 text-lg shadow-slip hover:brightness-95", late ? "bg-pen-soft" : "bg-go-soft")}>
                  {late ? t(lang, "homeBehind", { name: first ?? "", n: late }) : t(lang, "homeOnTrack", { name: first ?? "" })}
                </Link>
              </li>
            );
          })}
          <li><Link to="/guardian/updates" className="inline-flex min-h-11 items-center font-semibold underline">Weekly note and its settings</Link></li>
        </ul>
      )}
      {view === "children" && <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {kids.map((k) => {
          const items = s.workItems.filter((w) => w.studentId === k.id).map((w) => ({ w, a: s.assignments.find((a) => a.id === w.assignmentId)! })).sort((x, y) => x.a.dueAt - y.a.dueAt);
          const late = items.filter(({ w, a }) => a.dueAt < Date.now() && w.state !== "completed" && w.state !== "submitted");
          const done = items.filter(({ w }) => w.state === "completed" || w.state === "submitted").length;
          const first = k.name.split(" ")[0];
          return (
            <Card key={k.id} className="p-5" as="article">
              <p className="text-sm text-ink-2">{[s.classes.find((c) => c.id === k.classId)?.name, s.school.name].filter(Boolean).join(" · ")}</p>
              <h2 className="text-3xl font-black">{first}</h2>
              <p className={cx("mt-3 rounded-md p-3 text-lg", late.length ? "bg-pen-soft" : "bg-go-soft")}>
                {late.length
                  ? t(lang, "behind", { name: first ?? "", n: late.length })
                  : t(lang, "onTrack", { name: first ?? "" })}
                {" "}{t(lang, "handedIn", { done, total: items.length })}
              </p>
              <ul className="mt-4 divide-y divide-rule">
                {items.map(({ w, a }) => (
                  <li key={w.id} className="py-2.5">
                    <p className="font-semibold">{a.subject}: <span lang={titles[`assignment:${a.id}`] ? lang : undefined}>{titles[`assignment:${a.id}`] ?? a.title}</span></p>
                    <p className={cx("text-sm", w.state === "blocked" || w.state === "revision_requested" ? "text-pen" : "text-ink-2")}>{t(lang, w.state)} · {dueInWords(lang, a.dueAt, w.state === "completed" || w.state === "submitted")}</p>
                  </li>
                ))}
              </ul>
              {!s.policies[0]?.guardianGrades && <p className="mt-3 text-xs text-ink-2">Marks aren't shared by the school in the digest. Ask the class teacher if you need them.</p>}
            </Card>
          );
        })}
      </div>}

      {view === "updates" && <>
      <h2 className="mb-3 text-2xl font-black">Weekly note</h2>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <form className="space-y-4 rounded-lg border-2 border-ink bg-white p-5 shadow-slip" onSubmit={async (e) => { e.preventDefault(); if (await m.run(g.id, draft)) setSaved(true); }}>
          <Field label="Language"><Select value={draft.locale} onChange={(e) => edit({ locale: e.target.value })}>{LANGS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
          <Field label="Send it on Sundays at" hint="Sent to your Telegram. Urgent notes from a teacher can still come during the week."><Input type="time" required value={draft.digestTime} onChange={(e) => edit({ digestTime: e.target.value })} /></Field>
          <label className="flex items-start gap-3 rounded-md border-2 border-ink p-3">
            <input type="checkbox" className="mt-1 size-5 accent-ink" checked={draft.quiet} onChange={(e) => edit({ quiet: e.target.checked })} />
            <span><span className="block font-semibold">Quiet mode</span><span className="text-sm text-ink-2">For exam weeks or travel. We hold everything except messages the school marks urgent. Same as sending /quiet to the bot.</span></span>
          </label>
          {m.error && <ProblemNotice compact problem={m.error} />}
          {!DEMO && <p className="text-sm text-ink-2">Saving these isn't connected yet (needs <code className="font-mono">{MISSING.digest}</code>). Until then, send <strong>/quiet</strong> to @hallpass_aibot.</p>}
          <div className="flex items-center gap-3">
            <Button disabled={!DEMO || !dirty || m.pending}>{m.pending ? "Saving…" : "Save"}</Button>
            {saved && !dirty && <p role="status" className="text-sm font-semibold text-go">Saved</p>}
          </div>
        </form>
        <div className="rounded-[28px] border-2 border-ink bg-[#d9e6c8] p-3 shadow-slip" aria-label="Preview of the weekly note">
          <div className="rounded-xl border-2 border-ink bg-white p-4">
            <p className="font-mono text-[10px] uppercase tracking-wider text-ink-2">Hallpass · Sunday {draft.digestTime}{draft.quiet && " · held (quiet mode)"}</p>
            {kids.map((k) => {
              const items = s.workItems.filter((w) => w.studentId === k.id);
              return (
                <div key={k.id} className="mt-2">
                  <p className="font-bold">{(HEADING[draft.locale] ?? HEADING.en!)(k.name.split(" ")[0]!)}</p>
                  <p className="text-[15px]">{t(isLang(draft.locale) ? draft.locale : lang, "done")}: {items.filter((w) => w.state === "completed").length} · {t(isLang(draft.locale) ? draft.locale : lang, "waiting")}: {items.filter((w) => w.state === "submitted").length} · {t(isLang(draft.locale) ? draft.locale : lang, "todo")}: {items.filter((w) => !["completed", "submitted"].includes(w.state)).length}</p>
                </div>
              );
            })}
            <div className="mt-3 rounded border border-sky/40 py-1.5 text-center text-sm font-semibold text-sky">Seen</div>
          </div>
        </div>
      </div>
      </>}
    </>
  );
}
