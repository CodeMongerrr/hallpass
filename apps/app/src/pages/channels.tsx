// Settings -> Channels (#85): each chat channel as its own setup, its state and next step, what it can and can't
// do, and a test message to the admin's own account. Reads GET /ops/channels; nothing here shows a token or number.
import { useCallback, useEffect, useState } from "react";
import { ApiProblem, DEMO, api, useMutation } from "../lib/api";
import { Button, Card, PageHeader, ProblemNotice, Tabs, Tag } from "../ui/kit";

type State = "connected" | "needs_setup" | "check_link" | "restricted";
type Channel = {
  channel: string; label: string; state: State; summary: string; next: string | null; people: number; canTest: boolean;
  capabilities: { groups: boolean; buttons: boolean; receipts: boolean; files: boolean; note: string };
};
const LABEL: Record<State, string> = { connected: "Connected", needs_setup: "Needs setup", check_link: "Check link", restricted: "Delivery restricted" };
const TONE: Record<State, "go" | "bus" | "pen"> = { connected: "go", needs_setup: "pen", check_link: "bus", restricted: "bus" };

export function SettingsTabs() {
  return <Tabs items={[["/admin/settings", "Policy"], ["/admin/settings/channels", "Channels"], ["/admin/settings/library", "Library"], ["/admin/settings/privacy", "Data & privacy"]]} label="Settings sections" />;
}

export function AdminChannels() {
  const [list, setList] = useState<Channel[] | null>(null);
  const [error, setError] = useState<ApiProblem | null>(null);
  const [sent, setSent] = useState<string>("");
  const load = useCallback(() => {
    if (DEMO) return;
    api<{ channels: Channel[] }>("/ops/channels").then((r) => { setList(r.channels); setError(null); }, (e) => setError(e instanceof ApiProblem ? e : new ApiProblem("Couldn't check the channels.", 0, "internal")));
  }, []);
  useEffect(load, [load]);
  const test = useMutation((idemKey: string, channel: string) => api<{ to: string }>(`/ops/channels/${channel}/test`, { method: "POST", idemKey }).then((r) => setSent(`Test message queued to ${r.to}.`)));

  return (
    <>
      <PageHeader title="Settings" />
      <SettingsTabs />
      <p className="mb-4 max-w-2xl text-sm text-ink-2">Private work (hand-ins, doubts, drafts, consent) always goes to a private chat or the web, never to a class group. Telegram is the main channel; the others add to it.</p>
      {DEMO && <Card className="p-5"><p className="text-ink-2">Channel checks need the live school server.</p></Card>}
      {error && <ProblemNotice problem={error} onRetry={load} />}
      {!DEMO && !list && !error && <p className="text-ink-2" aria-busy="true">Checking channels…</p>}
      {test.error && <div className="mb-3"><ProblemNotice compact problem={test.error} /></div>}
      <p role="status" className="mb-3 text-sm">{sent}</p>
      <div className="grid gap-4 lg:grid-cols-3">
        {list?.map((c) => (
          <Card key={c.channel} className="p-5">
            <h2 className="font-extrabold">{c.label}</h2>
            <p className="mt-1"><Tag tone={TONE[c.state]}>{LABEL[c.state]}</Tag> <span className="text-sm text-ink-2">{c.people} {c.people === 1 ? "person" : "people"} linked</span></p>
            <p className="mt-2 text-sm">{c.summary}</p>
            {c.next && <p className="mt-1 text-sm"><span className="font-semibold">Next: </span>{c.next}</p>}
            <ul className="mt-3 text-sm text-ink-2">
              <li>Class groups: {c.capabilities.groups ? "yes" : "no"}</li>
              <li>Buttons: {c.capabilities.buttons ? "yes" : "no"}</li>
              <li>Delivery and read reports: {c.capabilities.receipts ? "yes" : "no"}</li>
              <li>{c.capabilities.note}</li>
            </ul>
            <Button tone="ghost" className="mt-3" type="button" loading={test.pending && test.pendingArgs?.[0] === c.channel} disabled={!c.canTest || test.pending || c.state === "needs_setup"} onClick={() => { setSent(""); void test.run(c.channel); }}>{test.pending && test.pendingArgs?.[0] === c.channel ? "Sending…" : "Send me a test"}</Button>
            {!c.canTest && <p className="mt-1 text-xs text-ink-2">Link your own account on this channel to send yourself a test.</p>}
          </Card>
        ))}
      </div>
    </>
  );
}
