// WebSocket to the school's SchoolLive Durable Object at /live/<schoolId>, reconnecting with
// exponential backoff (1s, 2s, 4s ... 30s, with jitter). Events go straight into the store.
import { useEffect } from "react";
import { actions } from "./store";
import type { LiveEvent } from "../mocks/types";

export const backoff = (attempt: number, rnd = Math.random()) => Math.min(30_000, 1000 * 2 ** attempt) * (0.75 + rnd * 0.5);

export function useLive(schoolId: string | undefined) {
  useEffect(() => {
    if (!schoolId) return;
    let ws: WebSocket | null = null, attempt = 0, timer: ReturnType<typeof setTimeout> | undefined, stopped = false;
    const connect = () => {
      actions.setLive("connecting");
      const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live/${encodeURIComponent(schoolId)}`;
      ws = new WebSocket(url);
      ws.onopen = () => { attempt = 0; actions.setLive("open"); };
      ws.onmessage = (m) => {
        try { actions.applyLive(JSON.parse(String(m.data)) as LiveEvent); } catch { /* ignore malformed frames */ }
      };
      ws.onclose = () => {
        if (stopped) return;
        // No live route yet in dev: say so instead of pretending, and keep retrying quietly.
        actions.setLive(attempt >= 2 ? "mock" : "closed");
        timer = setTimeout(connect, backoff(attempt++));
      };
    };
    connect();
    const onVisible = () => { if (document.visibilityState === "visible" && ws?.readyState === WebSocket.CLOSED) { clearTimeout(timer); attempt = 0; connect(); } };
    document.addEventListener("visibilitychange", onVisible);
    return () => { stopped = true; clearTimeout(timer); ws?.close(); document.removeEventListener("visibilitychange", onVisible); };
  }, [schoolId]);
}
