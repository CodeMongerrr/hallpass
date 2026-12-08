import { DurableObject } from "cloudflare:workers";

// One instance per school. Dashboards hold a hibernating WebSocket; writers call broadcast().
// Not reachable from the internet: the Worker checks the session and picks the instance from the
// session's school (never from the URL) before forwarding the upgrade here, with the viewer's scope.

// Who is on the socket, as the Worker resolved it from the session (never from the client).
export type LiveScope = { userId: string; role: "admin" | "teacher" | "student" | "guardian"; classIds: string[]; studentIds: string[] };
type Event = { type: string; classId?: string; studentId?: string; workItemId?: string; [k: string]: unknown };

// What a viewer may receive. Admins: everything in their school. Teachers: their classes' events, plus staff-wide
// tracker and cover events. Students and guardians: only events about their own (or their children's) work,
// which must name the student; anything else, including class-wide and staff events, is not sent.
export function visible(s: LiveScope, e: Event): boolean {
  if (s.role === "admin") return true;
  if (s.role === "teacher") return e.type.startsWith("tracker.") || e.type.startsWith("cover.") || (!!e.classId && s.classIds.includes(e.classId));
  return !!e.studentId && s.studentIds.includes(e.studentId);
}

export class SchoolLive extends DurableObject<Env> {
  async fetch(req: Request) {
    if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    let scope: LiveScope;
    try { scope = JSON.parse(req.headers.get("X-Hallpass-Scope") ?? ""); } catch { return new Response("forbidden", { status: 403 }); }
    if (!scope?.userId || !scope.role) return new Response("forbidden", { status: 403 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server!, [scope.userId]); // tag: lets us drop one user's sockets on logout later
    try { server!.serializeAttachment(scope); } // survives hibernation; 2 KB limit (about 50 class ids)
    catch {
      // Never leave an accepted socket without a scope behind: it would get nothing and the client would retry forever.
      server!.close(1011, "scope too large");
      console.error(JSON.stringify({ at: "live", outcome: "scope_too_large", role: scope.role, classIds: scope.classIds.length }));
      return new Response("scope too large", { status: 500 });
    }
    return new Response(null, { status: 101, webSocket: client });
  }
  // Hibernation API: the DO sleeps between messages. Clients only listen; a ping keeps proxies happy.
  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer) {
    if (msg === "ping") ws.send("pong");
  }
  async webSocketClose(ws: WebSocket, code: number) {
    ws.close(code, "bye");
  }
  async broadcast(event: Event) {
    const sockets = this.ctx.getWebSockets();
    // Work events name a work item, not a student. Students and guardians are matched on the student, so look it up
    // here (one read, and only when such a socket is open) instead of trusting every emitter to add it.
    if (!event.studentId && event.workItemId && sockets.some((ws) => { const r = (ws.deserializeAttachment() as LiveScope | null)?.role; return r === "student" || r === "guardian"; })) {
      const w = await this.env.DB.prepare(`SELECT student_id FROM work_items WHERE id = ?`).bind(event.workItemId).first<{ student_id: string }>();
      if (w) event = { ...event, studentId: w.student_id };
    }
    const msg = JSON.stringify(event);
    for (const ws of sockets) {
      const scope = ws.deserializeAttachment() as LiveScope | null;
      if (!scope || !visible(scope, event)) continue; // a socket without a scope gets nothing
      try { ws.send(msg); } catch { /* socket already gone */ }
    }
  }
}
