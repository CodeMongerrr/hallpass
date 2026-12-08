// WebSocket to the school's SchoolLive Durable Object at /live. The Worker picks the school from the
// session cookie, never from the URL. Reconnects with exponential backoff (1s, 2s, 4s ... 30s, jittered).
import { useEffect } from "react";
import { actions, getState } from "./store";
import { DEMO } from "./api";
import type { LiveEvent } from "../../worker/api/types";

export const backoff = (attempt: number, rnd = Math.random()) => Math.min(30_000, 1000 * 2 ** attempt) * (0.75 + rnd * 0.5);

let reloadTimer: ReturnType<typeof setTimeout> | undefined;
/** Real mode: any change reloads the school, batched over 400 ms so a burst of events costs one fetch. */
const reloadSoon = () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(() => void actions.load(), 400); };

export function applyLiveEvent(e: LiveEvent) {
  if (!DEMO) {
    const s = getState();
    // A teacher's screens only show their own classes; other classes' events change nothing for them.
    if ((s.me?.role === "teacher" || s.me?.role === "coordinator") && "classId" in e && !(s.me.classIds ?? []).includes(e.classId)) return;
    // Our own write already reloaded; its echo from the socket doesn't need another full reload.
    if (s.sync.at && Date.now() - s.sync.at < 1500) return;
    return reloadSoon();
  }
  switch (e.type) {
    case "work.changed": return actions.moveWork(e.workItemId, e.state);
    case "tracker.checkin": return actions.checkin({ teacherId: e.teacherId, roomId: e.roomId ?? undefined, status: e.status, via: "web" });
    default: return;
  }
}

/** Opens one socket while signed in. `schoolId` only decides when to reconnect (sign-in, school switch). */
export function useLive(schoolId: string | undefined) {
  useEffect(() => {
    if (!schoolId) return;
    let ws: WebSocket | null = null, attempt = 0, stopped = false, opened = false;
    let retry: ReturnType<typeof setTimeout> | undefined, ping: ReturnType<typeof setInterval> | undefined;
    const connect = () => {
      if (!opened && attempt < 2) actions.setLive("connecting");
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live`);
      ws.onopen = () => {
        // Events sent while we were away are lost, so a reconnect refetches instead of trusting the board.
        if (opened) void actions.load();
        opened = true; attempt = 0; actions.setLive("open"); ping = setInterval(() => ws?.send("ping"), 25_000); };
      ws.onmessage = (m) => {
        if (m.data === "pong") return;
        try { applyLiveEvent(JSON.parse(String(m.data)) as LiveEvent); } catch { /* ignore malformed frames */ }
      };
      ws.onclose = () => {
        clearInterval(ping);
        if (stopped) return;
        // No session or no live route yet (mock mode): say so, keep retrying quietly.
        // "Reconnecting" only after a live socket dropped; one that never connected ends as "demo".
        actions.setLive(opened ? "closed" : attempt < 2 ? "connecting" : "mock");
        retry = setTimeout(connect, backoff(attempt++));
      };
    };
    connect();
    const onVisible = () => {
      if (document.visibilityState === "visible" && ws?.readyState === WebSocket.CLOSED) { clearTimeout(retry); attempt = 0; connect(); }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => { stopped = true; clearTimeout(retry); clearInterval(ping); ws?.close(); document.removeEventListener("visibilitychange", onVisible); };
  }, [schoolId]);
}
