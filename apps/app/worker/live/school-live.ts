import { DurableObject } from "cloudflare:workers";

// One instance per school. Dashboards hold a hibernating WebSocket; writers call broadcast().
// Not reachable from the internet: the Worker checks the session and picks the instance from the
// session's school (never from the URL) before forwarding the upgrade here, with the viewer's scope.

// Who is on the socket, as the Worker resolved it from the session (never from the client).
export type LiveScope = { userId: string; schoolId: string; role: "admin" | "coordinator" | "teacher" | "student" | "guardian"; classIds: string[]; studentIds: string[] };
type Event = { type: string; classId?: string; studentId?: string; workItemId?: string; [k: string]: unknown };
// What rides on the socket itself: small, so it always fits the 2 KB attachment limit. The id lists live in
// storage under scope:<userId>, so a teacher with many classes is fine.
type Attachment = { userId: string; schoolId: string; role: LiveScope["role"]; connectedAt: number };
type Lists = Pick<LiveScope, "classIds" | "studentIds">;

// A socket lives no longer than the session that opened it (Better Auth: 7 days, api/auth.ts).
export const MAX_SOCKET_AGE_MS = 7 * 24 * 3_600_000;
const CLOSE_SCOPE_CHANGED = 4401; // the client reconnects and gets a fresh scope, or a 401 if signed out

// What a viewer may receive. Admins: everything in their school. Teachers: their classes' events, plus staff-wide
// tracker and cover events. Students and guardians: only events about their own (or their children's) work,
// which must name the student; anything else, including class-wide and staff events, is not sent. Doubts are between a
// student and the school: never sent to guardians.
export function visible(s: Pick<LiveScope, "role"> & Lists, e: Event): boolean {
  if (s.role === "admin") return true;
  // Coordinators see what the teachers of their grades see (classIds = classes in their grades).
  if (s.role === "teacher" || s.role === "coordinator") return e.type.startsWith("tracker.") || e.type.startsWith("cover.") || (!!e.classId && s.classIds.includes(e.classId));
  if (s.role === "guardian" && e.type.startsWith("doubt.")) return false;
  return !!e.studentId && s.studentIds.includes(e.studentId);
}

export class SchoolLive extends DurableObject<Env> {
  private lists = new Map<string, Lists>(); // userId -> scope lists; refilled from storage after hibernation

  async fetch(req: Request) {
    if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    let scope: LiveScope;
    try { scope = JSON.parse(req.headers.get("X-Hallpass-Scope") ?? ""); } catch { return new Response("bad scope", { status: 400 }); }
    if (!scope?.userId || !scope.role || !scope.schoolId) return new Response("bad scope", { status: 400 });
    const lists: Lists = { classIds: scope.classIds ?? [], studentIds: scope.studentIds ?? [] };
    await this.ctx.storage.put(`scope:${scope.userId}`, lists);
    this.lists.set(scope.userId, lists);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server!, [scope.userId]); // tag: closeUser() finds this user's sockets
    server!.serializeAttachment({ userId: scope.userId, schoolId: scope.schoolId, role: scope.role, connectedAt: Date.now() } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  // Hibernation API: the DO sleeps between messages. Clients only listen; their ping is also when an old socket is retired.
  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer) {
    if (this.expired(ws)) return;
    if (msg === "ping") ws.send("pong");
  }
  async webSocketClose(ws: WebSocket, code: number) {
    ws.close(code, "bye");
  }

  private expired(ws: WebSocket) {
    const a = ws.deserializeAttachment() as Attachment | null;
    if (a && Date.now() - a.connectedAt <= MAX_SOCKET_AGE_MS) return false;
    try { ws.close(CLOSE_SCOPE_CHANGED, "session expired"); } catch { /* already closed */ }
    return true;
  }

  // Logout, a guardian unlinked, a teacher moved off a class: drop that user's sockets so a stale scope can't keep
  // receiving. The client reconnects and the Worker builds the scope again (or refuses, if signed out).
  async closeUser(userId: string) {
    const sockets = this.ctx.getWebSockets(userId);
    for (const ws of sockets) { try { ws.close(CLOSE_SCOPE_CHANGED, "scope changed"); } catch { /* already closed */ } }
    this.lists.delete(userId);
    await this.ctx.storage.delete(`scope:${userId}`);
    return sockets.length;
  }

  private async listsFor(userIds: string[]) {
    const missing = [...new Set(userIds)].filter((u) => !this.lists.has(u));
    for (let i = 0; i < missing.length; i += 128) { // storage.get takes at most 128 keys
      const got = await this.ctx.storage.get<Lists>(missing.slice(i, i + 128).map((u) => `scope:${u}`));
      for (const [k, v] of got) this.lists.set(k.slice(6), v);
    }
  }

  async broadcast(event: Event) {
    const live = this.ctx.getWebSockets().filter((ws) => !this.expired(ws)).map((ws) => ({ ws, a: ws.deserializeAttachment() as Attachment | null }));
    await this.listsFor(live.flatMap((x) => (x.a ? [x.a.userId] : [])));
    // Work events name a work item, not a student. Students and guardians are matched on the student, so look it up
    // here (one read, and only when such a socket is open) instead of trusting every emitter to add it.
    const family = live.find((x) => x.a?.role === "student" || x.a?.role === "guardian");
    if (!event.studentId && event.workItemId && family) {
      const w = await this.env.DB.prepare(`SELECT student_id FROM work_items WHERE id = ? AND school_id = ?`).bind(event.workItemId, family.a!.schoolId).first<{ student_id: string }>();
      if (w) event = { ...event, studentId: w.student_id };
    }
    const msg = JSON.stringify(event);
    for (const { ws, a } of live) {
      const lists = a && this.lists.get(a.userId);
      if (!a || !lists || !visible({ role: a.role, ...lists }, event)) continue; // no scope: nothing is sent
      try { ws.send(msg); } catch { /* socket already gone */ }
    }
  }
}

// For writers that change who can see what (sign-out, guardian unlink, class change): drop that user's live sockets.
export const dropLiveUser = (env: Env, schoolId: string, userId: string) =>
  env.SCHOOL_LIVE.get(env.SCHOOL_LIVE.idFromName(schoolId)).closeUser(userId);
