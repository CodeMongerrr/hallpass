// #76: what changed on a teacher's day (cover given or received, rooms moved), with when each was published,
// and lessons whose notes aren't shared yet. Real mode only; the schedule above never waits on it.
import { useEffect, useState } from "react";
import type { DayChanges } from "../../worker/api/types";
import { ApiProblem, DEMO, api, useMutation } from "../lib/api";
import { useStore } from "../lib/store";
import { Button, Card, LinkButton, ProblemNotice, plural } from "../ui/kit";

const at = (iso: string | null, tz: string) => (iso ? new Intl.DateTimeFormat("en-IN", { timeZone: tz, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(iso)) : null);

/** Today's changes for the signed-in teacher; one fetch shared by the card and the day's period list. */
export function useDayChanges(date: string) {
  const [day, setDay] = useState<DayChanges>();
  const [error, setError] = useState<ApiProblem>();
  const load = () => api<DayChanges>(`/api/me/day?date=${date}`).then((d) => { setDay(d); setError(undefined); },
    (e) => setError(e instanceof ApiProblem ? e : new ApiProblem("Couldn't load today's changes.", 0, "unknown")));
  useEffect(() => { if (!DEMO && date) void load(); }, [date]);
  // A lesson moved for today: its room name, to show instead of the usual one.
  const movedRoom = (slotId: string) => day?.changes.find((c) => c.slotId === slotId && c.kind === "room")?.roomName ?? null;
  return { day, error, load, movedRoom };
}

export function WhatChangedToday({ changes: { day, error, load } }: { changes: ReturnType<typeof useDayChanges> }) {
  const tz = useStore().school.timezone;
  const respond = useMutation(async (idemKey, id: string, accept: boolean) => {
    await api(`/api/cover/${id}/respond`, { method: "POST", idemKey, body: { accept } });
    await load();
  });
  if (DEMO) return null;
  return (
    <Card className="p-5" as="div" aria-live="polite">
      <p className="font-mono text-xs uppercase tracking-wider text-ink-2">What changed today</p>
      {error ? <div className="mt-2"><ProblemNotice problem={error} compact onRetry={() => void load()} /></div>
        : !day ? <p className="mt-2 text-sm text-ink-2">Checking for changes…</p>
        : <>
          {day.changes.length === 0 ? <p className="mt-2 text-lg font-semibold">No changes to your day.</p> : (
            <ul className="mt-2 space-y-2">{day.changes.map((c) => {
              const lesson = `${c.className ?? "Duty"} ${c.subject ?? ""}`.trim();
              const what = c.kind === "covering" ? `You cover ${lesson}${c.otherTeacher ? ` for ${c.otherTeacher}` : ""}${c.roomName ? ` in ${c.roomName}` : ""}`
                : c.kind === "covered" ? `${c.otherTeacher ?? "Someone"} covers your ${lesson}`
                : c.kind === "not_covered" ? `Your ${lesson} has no cover yet`
                : `${lesson} moves to ${c.roomName ?? "another room"}`;
              return <li key={`${c.kind}:${c.slotId}`} className="text-sm">
                <span className="font-semibold tabular-nums">{c.start}–{c.end}</span> · {what}
                {at(c.publishedAt, tz) && <span className="block text-ink-2">Published {at(c.publishedAt, tz)}</span>}
                {c.kind === "covering" && c.coverRequestId && (c.accepted ? <span className="block font-semibold text-go">You accepted</span> : (
                  <span className="mt-1 flex flex-wrap gap-2">
                    <Button tone="bus" loading={respond.pending && respond.pendingArgs?.[0] === c.coverRequestId && respond.pendingArgs?.[1] === true} disabled={respond.pending} onClick={() => void respond.run(c.coverRequestId!, true)}>{respond.pending && respond.pendingArgs?.[0] === c.coverRequestId && respond.pendingArgs?.[1] === true ? "Accepting…" : "Accept"}</Button>
                    <Button tone="ghost" loading={respond.pending && respond.pendingArgs?.[0] === c.coverRequestId && respond.pendingArgs?.[1] === false} disabled={respond.pending} onClick={() => void respond.run(c.coverRequestId!, false)}>{respond.pending && respond.pendingArgs?.[0] === c.coverRequestId && respond.pendingArgs?.[1] === false ? "Declining…" : "Can't cover"}</Button>
                  </span>
                ))}
              </li>;
            })}</ul>
          )}
          {respond.error && <div className="mt-2"><ProblemNotice problem={respond.error} compact onRetry={() => void load()} /></div>}
          {day.notesToShare > 0 && <LinkButton to="/teacher/classes" tone="ghost" className="mt-3">Share notes for {plural(day.notesToShare, "lesson")}</LinkButton>}
        </>}
    </Card>
  );
}
