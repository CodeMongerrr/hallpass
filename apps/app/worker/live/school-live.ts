import { DurableObject } from "cloudflare:workers";

// One instance per school. Dashboards hold a hibernating WebSocket; writers call broadcast().
export class SchoolLive extends DurableObject<Env> {
  async fetch(req: Request) {
    if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server!);
    return new Response(null, { status: 101, webSocket: client });
  }
  async broadcast(event: unknown) {
    const msg = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) ws.send(msg);
  }
}
