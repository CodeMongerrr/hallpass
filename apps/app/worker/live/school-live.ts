import { DurableObject } from "cloudflare:workers";

// One instance per school. Dashboards hold a hibernating WebSocket; writers call broadcast().
// Not reachable from the internet: the Worker checks the session and picks the instance from the
// session's school (never from the URL) before forwarding the upgrade here.
export class SchoolLive extends DurableObject<Env> {
  async fetch(req: Request) {
    if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    const userId = req.headers.get("X-Hallpass-User");
    if (!userId) return new Response("forbidden", { status: 403 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server!, [userId]); // tag: lets us drop one user's sockets on logout later
    return new Response(null, { status: 101, webSocket: client });
  }
  // Hibernation API: the DO sleeps between messages. Clients only listen; a ping keeps proxies happy.
  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer) {
    if (msg === "ping") ws.send("pong");
  }
  async webSocketClose(ws: WebSocket, code: number) {
    ws.close(code, "bye");
  }
  async broadcast(event: unknown) {
    const msg = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(msg); } catch { /* socket already gone */ }
    }
  }
}
