import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useStore, type State } from "../lib/store";
import { ApiProblem, DEMO, api, useMutation } from "../lib/api";
import { LANGS, OFFERED, dueInWords, homeSummary, isLang, t, type Lang } from "../lib/translate";

import { Button, Card, Empty, Field, PageHeader, ProblemNotice, Select, Input, cx, fmtDue } from "../ui/kit";
import type { WorkState } from "../mocks/types";
import type { GuardianDelivery, GuardianUpdate, TranslationsRes } from "../../worker/api/types";




/** Home: one line per child. Children: each child in full. Updates: the weekly note and its settings. */
export function GuardianHome({ view = "home" }: { view?: "home" | "children" | "updates" }) {
  const s = useStore();
  const me = s.me!;
  // Real mode has no guardian profile endpoint yet: build one from /api/me with the default digest settings.
  const g = s.guardians.find((x) => x.id === me.userId) ?? s.guardians[0] ?? { id: me.userId, name: me.name, phone: "", locale: me.locale, digestTime: "19:30", quiet: false, childIds: me.childIds ?? [] };
  const kids = s.students.filter((st) => g.childIds.includes(st.id));
  // One child at a time, kept in the address; the heading and list change together.
  const [params, setParams] = useSearchParams();
  const shownKid = kids.find((k) => k.id === params.get("child")) ?? kids[0];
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
            const sum = homeSummary(items.map(({ w, a }) => ({ state: w.state, dueAt: a.dueAt })));
            const first = k.name.split(" ")[0];
            return (
              <li key={k.id}>
                <Link to={`/guardian/children?child=${k.id}`} className={cx("block rounded-lg border-2 border-ink p-5 text-lg shadow-slip hover:brightness-95", sum.key === "homeOnTrack" || sum.key === "homeOpen" ? "bg-go-soft" : "bg-pen-soft")}>
                  {t(lang, sum.key, { name: first ?? "", n: sum.n })}
                </Link>
              </li>
            );
          })}
          <li><Link to="/guardian/updates" className="inline-flex min-h-11 items-center font-semibold underline">Messages and how you get them</Link></li>
        </ul>
      )}
      {view === "children" && kids.length > 1 && (
        <div role="tablist" aria-label="Child" className="mb-4 flex flex-wrap gap-1">
          {kids.map((k) => <button key={k.id} type="button" role="tab" aria-selected={k.id === shownKid?.id} onClick={() => setParams((q) => { const n = new URLSearchParams(q); n.set("child", k.id); return n; }, { replace: true })}
            className={cx("min-h-11 rounded-md border-2 border-ink px-4 font-semibold", k.id === shownKid?.id ? "bg-ink text-bus" : "bg-white hover:bg-bus-soft")}>{k.name.split(" ")[0]}</button>)}
        </div>
      )}
      {view === "children" && <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {kids.filter((k) => k.id === shownKid?.id).map((k) => {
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

      {view === "updates" && <FamilyUpdates kids={kids} lang={lang} />}
    </>
  );
}

type Kid = State["students"][number];

type WeeklyDigest = { id: string; studentId: string; firstName: string; weekOf: string; text: string; language: string; note: string | null; todo: string[]; createdAt: string; seenAt: string | null };

/** Messages sent about the family's children, each with what happened, what they can do, and a Seen receipt. */
function FamilyUpdates({ kids, lang }: { kids: Kid[]; lang: Lang }) {
  const s = useStore();
  const [updates, setUpdates] = useState<GuardianUpdate[] | null>(null);
  const [delivery, setDelivery] = useState<GuardianDelivery | null>(null);
  const [error, setError] = useState<ApiProblem | null>(null);
  const [digests, setDigests] = useState<WeeklyDigest[]>([]);
  const [cadence, setCadence] = useState<"weekly" | "web_only">("weekly");
  useEffect(() => {
    if (DEMO) {
      // Demo: the late and stuck work of the children stands in for messages already sent.
      setUpdates(s.workItems.filter((w) => kids.some((k) => k.id === w.studentId) && (w.state === "blocked" || (w.state !== "completed" && w.state !== "submitted" && (s.assignments.find((a) => a.id === w.assignmentId)?.dueAt ?? Infinity) < Date.now()))).slice(0, 3)
        .map((w) => { const a = s.assignments.find((x) => x.id === w.assignmentId)!; const k = kids.find((x) => x.id === w.studentId)!;
          return { id: w.id, studentId: k.id, firstName: k.name.split(" ")[0]!, kind: w.state === "blocked" ? "stuck" : "overdue", assignmentTitle: a.title, subject: a.subject, dueAt: new Date(a.dueAt).toISOString(), sentAt: new Date(w.lastActivityAt).toISOString(), seenAt: null }; }));
      setDelivery({ telegramLinked: true, locale: lang, children: kids.map((k) => ({ studentId: k.id, firstName: k.name.split(" ")[0]!, messages: true })) });
      return;
    }
    let live = true;
    Promise.all([api<GuardianUpdate[]>("/api/guardian/updates"), api<GuardianDelivery>("/api/guardian/delivery"), api<WeeklyDigest[]>("/api/guardian/digests"), api<{ digest: "weekly" | "web_only" }>("/api/guardian/digest-cadence")])
      .then(([u, d, dg, c]) => { if (live) { setUpdates(u); setDelivery(d); setDigests(dg); setCadence(c.digest); } }, (e) => live && setError(e instanceof ApiProblem ? e : new ApiProblem("Couldn't load your updates.", 0, "internal")));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.sync.at]);
  const seen = useMutation(async (_k: string, id: string) => {
    const u = DEMO ? { ...updates!.find((x) => x.id === id)!, seenAt: new Date().toISOString() } : await api<GuardianUpdate>(`/api/guardian/updates/${encodeURIComponent(id)}/seen`, { method: "POST" });
    setUpdates((list) => list?.map((x) => (x.id === id ? u : x)) ?? null);
  });
  const digestSeen = useMutation(async (_k: string, id: string) => {
    const d = await api<WeeklyDigest>(`/api/guardian/digests/${encodeURIComponent(id)}/seen`, { method: "POST" });
    setDigests((list) => list.map((x) => (x.id === id ? d : x)));
  });
  const setCad = useMutation(async (_k: string, digest: "weekly" | "web_only") => { setCadence((await api<{ digest: "weekly" | "web_only" }>("/api/guardian/digest-cadence", { method: "PUT", body: { digest } })).digest); });
  const toggle = useMutation(async (_k: string, studentId: string, messages: boolean) => {
    const d = DEMO ? { ...delivery!, children: delivery!.children.map((c) => (c.studentId === studentId ? { ...c, messages } : c)) } : await api<GuardianDelivery>("/api/guardian/delivery", { method: "PUT", body: { studentId, messages } });
    setDelivery(d);
  });
  const time = (iso: string) => new Date(iso).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  if (error) return <ProblemNotice problem={error} />;
  if (!updates || !delivery) return <p aria-busy="true" className="text-ink-2">Loading your updates…</p>;
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.4fr_1fr]">
      <section aria-labelledby="msgs">
        {digests.length > 0 && (
          <div className="mb-8">
            <h2 className="mb-3 text-2xl font-black">This week</h2>
            <ul className="space-y-3">
              {digests.map((d) => (
                <li key={d.id}>
                  <Card className={cx("p-5", !d.seenAt && "border-pen")} as="article">
                    <p className="font-mono text-xs uppercase tracking-wider text-ink-2">{d.firstName} · week of {new Date(d.weekOf).toLocaleDateString([], { day: "numeric", month: "short" })}</p>
                    <h3 className="mt-1 font-extrabold">What happened</h3>
                    <p className="whitespace-pre-line" lang={d.language}>{d.text}</p>
                    <h3 className="mt-2 font-extrabold">What you can do</h3>
                    <ul className="list-disc pl-5">{d.todo.map((t) => <li key={t}>{t}</li>)}</ul>
                    {d.note?.startsWith("language_unavailable:") && <p className="mt-2 text-sm text-ink-2">This is in English because your language isn't available for updates yet.</p>}
                    <div className="mt-3 flex flex-wrap items-center gap-3">
                      {d.seenAt ? <p role="status" className="text-sm font-semibold text-go">Seen {time(d.seenAt)}</p>
                        : <Button tone="ghost" disabled={digestSeen.pending} onClick={() => void digestSeen.run(d.id)}>Mark as seen</Button>}
                      <p className="text-xs text-ink-2">Seen tells the school you read it. It doesn't close anything for {d.firstName}.</p>
                    </div>
                  </Card>
                </li>
              ))}
            </ul>
            {digestSeen.error && <div className="mt-3"><ProblemNotice compact problem={digestSeen.error} /></div>}
          </div>
        )}
        <h2 id="msgs" className="mb-3 text-2xl font-black">Messages about your children</h2>
        {updates.length === 0 ? <Empty title="Nothing needs you right now">When a teacher needs your help with a child's work, the message shows here too.</Empty> : (
          <ul className="space-y-3">
            {updates.map((u) => (
              <li key={u.id}>
                <Card className={cx("p-5", !u.seenAt && "border-pen")} as="article">
                  <p className="font-mono text-xs uppercase tracking-wider text-ink-2">{u.firstName} · sent {time(u.sentAt)}</p>
                  <h3 className="mt-1 font-extrabold">What happened</h3>
                  <p>{u.kind === "stuck" ? `${u.firstName} told the teacher they're stuck on ${u.subject ? `${u.subject}: ` : ""}${u.assignmentTitle}.` : `${u.firstName}'s ${u.subject ? `${u.subject}: ` : ""}${u.assignmentTitle} isn't handed in yet (${dueInWords(lang, Date.parse(u.dueAt), false)}).`}</p>
                  <h3 className="mt-2 font-extrabold">What you can do</h3>
                  <p>{u.kind === "stuck" ? `Ask ${u.firstName} what they're stuck on. The teacher has seen it too.` : `Ask ${u.firstName} about it, or message the class teacher if something is in the way.`}</p>
                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    {u.seenAt ? <p role="status" className="text-sm font-semibold text-go">Seen {time(u.seenAt)}</p>
                      : <Button tone="ghost" loading={seen.pending && seen.pendingArgs?.[0] === u.id} disabled={seen.pending} onClick={() => void seen.run(u.id)}>{seen.pending && seen.pendingArgs?.[0] === u.id ? "Marking…" : "Mark as seen"}</Button>}
                    <p className="text-xs text-ink-2">Seen tells the school you read it. It doesn't close anything for {u.firstName}.</p>
                  </div>
                </Card>
              </li>
            ))}
          </ul>
        )}
        {seen.error && <div className="mt-3"><ProblemNotice compact problem={seen.error} /></div>}
      </section>
      <section aria-labelledby="how" className="h-fit rounded-lg border-2 border-ink bg-white p-5 shadow-slip">
        <h2 id="how" className="text-xl font-black">How you get updates</h2>
        <p className="mt-2 text-sm"><strong>Telegram:</strong> {delivery.telegramLinked ? (delivery.preferredChannel === "telegram" ? "linked (messages go here)." : "linked.") : "not linked yet."}</p>
        <p className="mt-1 text-sm"><strong>WhatsApp:</strong> {delivery.whatsappLinked ? (delivery.preferredChannel === "whatsapp" ? "linked (messages go here)." : "linked.") : "not linked yet. Send JOIN with your school invite code to the school's WhatsApp number."}</p>
        {delivery.discordLinked && <p className="mt-1 text-sm"><strong>Discord:</strong> {delivery.preferredChannel === "discord" ? "linked (messages go here)." : "linked."}</p>}
        {!delivery.telegramLinked && !delivery.whatsappLinked && !delivery.discordLinked && <p className="mt-1 text-xs text-ink-2">Open your invite link in Telegram or WhatsApp to get reminders and weekly updates there. Until then they stay here.</p>}
        {(delivery.telegramLinked || delivery.whatsappLinked || delivery.discordLinked) && <p className="mt-1 text-xs text-ink-2">Send <code>/channels</code> in chat to choose which app gets your messages.</p>}
        <p className="mt-2 text-sm"><strong>Language:</strong> {LANGS.find(([k]) => k === delivery.locale)?.[1] ?? delivery.locale}. Change it with Translate above.</p>
        <fieldset className="mt-4">
          <legend className="font-semibold">Chat messages about</legend>
          {delivery.children.map((c) => (
            <label key={c.studentId} className="flex min-h-11 items-center gap-3">
              <input type="checkbox" className="size-5 accent-ink" checked={c.messages} disabled={toggle.pending} aria-busy={(toggle.pending && toggle.pendingArgs?.[0] === c.studentId) || undefined} onChange={(e) => void toggle.run(c.studentId, e.target.checked)} />
              <span>{c.firstName}{toggle.pending && toggle.pendingArgs?.[0] === c.studentId ? <span className="text-sm text-ink-2"> · saving…</span> : !c.messages && <span className="text-sm text-ink-2"> · paused. You still see {c.firstName}'s page here.</span>}</span>
            </label>
          ))}
        </fieldset>
        {toggle.error && <ProblemNotice compact problem={toggle.error} />}
        {!DEMO && (
          <fieldset className="mt-4">
            <legend className="font-semibold">Weekly digest</legend>
            {([["weekly", "A weekly copy in chat, and on this page"], ["web_only", "On this page only"]] as const).map(([v, label]) => (
              <label key={v} className="flex min-h-11 items-center gap-3">
                <input type="radio" name="cadence" className="size-5 accent-ink" checked={cadence === v} disabled={setCad.pending} onChange={() => void setCad.run(v)} />
                <span>{label}</span>
              </label>
            ))}
            {setCad.error && <ProblemNotice compact problem={setCad.error} />}
            <p className="mt-1 text-xs text-ink-2">Sunday evening. Ask for one any time with /digest in chat.</p>
          </fieldset>
        )}
        <p className="mt-3 text-xs text-ink-2">Pausing works at once, including for messages already waiting to go.</p>
      </section>
    </div>
  );
}
