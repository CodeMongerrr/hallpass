// Discord Gateway connection, for chat messages ("stuck on Q3" in #7b-classroom) and instant role-change checks.
// Off unless DISCORD_GATEWAY=on. One instance ("main") holds the bot's single WebSocket. The alarm is the
// supervisor: it sends heartbeats, and reconnects (resuming the session) when an ack is missed, the socket
// closed, or the object was evicted. Each message is stored before its sequence number is saved, so after a
// crash the resume replays from the last stored message, and the unique index drops what was already stored.
import { DurableObject } from "cloudflare:workers";
import { ingest } from "./gateway";
import { discord, syncRoles } from "./discord-guild";

const INTENTS = (1 << 0) | (1 << 1) | (1 << 9) | (1 << 12) | (1 << 15); // guilds, members, guild messages, DMs, message content
const FATAL = new Set([4004, 4010, 4011, 4012, 4013, 4014]); // bad token, sharding, bad or disallowed intents: retrying won't help
type Payload = { op: number; d: any; s: number | null; t: string | null }; // eslint-disable-line @typescript-eslint/no-explicit-any
type State = { enabled?: boolean; sessionId?: string; resumeUrl?: string; seq?: number | null };

export const gatewayOn = (env: Env) => (env as { DISCORD_GATEWAY?: string }).DISCORD_GATEWAY === "on";

export class DiscordGateway extends DurableObject<Env> {
  ws?: WebSocket;
  acked = true;
  interval = 41_250;
  threads = new Map<string, string>(); // thread id -> parent channel id
  chain: Promise<void> = Promise.resolve(); // events are handled one at a time, in order
  connecting?: Promise<void>; // one connect at a time: start() and the alarm must not open two sockets
  failures = 0; // consecutive connect failures, for backoff
  stuck = { seq: -1, count: 0 }; // an event that keeps failing to store
  dirtyGuilds = new Set<string>(); // role changes seen; synced on the next heartbeat, outside the event queue
  linked?: { at: number; ids: Set<string> }; // servers bound to a school, refreshed every minute

  // Messages from servers no school has set up are dropped before they cost a lookup, a write or a model call.
  private async isLinked(guildId: string) {
    if (!this.linked || Date.now() - this.linked.at > 60_000) {
      const r = await this.env.DB.prepare(`SELECT guild_id FROM discord_guilds`).all<{ guild_id: string }>();
      this.linked = { at: Date.now(), ids: new Set(r.results.map((x) => x.guild_id)) };
    }
    return this.linked.ids.has(guildId);
  }

  private async state(): Promise<State> { return (await this.ctx.storage.get<State>("state")) ?? {}; }
  private async save(patch: Partial<State>) { await this.ctx.storage.put("state", { ...(await this.state()), ...patch }); }
  private send(p: { op: number; d: unknown }) { this.ws?.send(JSON.stringify(p)); }

  async start() {
    if (!gatewayOn(this.env)) return { started: false, reason: "DISCORD_GATEWAY is not on" };
    await this.save({ enabled: true });
    await this.ctx.storage.setAlarm(Date.now()); // the alarm connects, with backoff if it fails
    return { started: true };
  }
  async stop() {
    await this.save({ enabled: false, sessionId: undefined, resumeUrl: undefined, seq: null });
    this.ws?.close(1000, "stopped");
    this.ws = undefined;
    await this.ctx.storage.deleteAlarm();
    return { stopped: true };
  }
  async status() { const s = await this.state(); return { enabled: !!s.enabled, connected: !!this.ws, resumable: !!s.sessionId, seq: s.seq ?? null }; }

  // Called by the 15-minute cron: if enabled and the supervisor alarm was lost, arm it again.
  async ensure() {
    if (gatewayOn(this.env) && (await this.state()).enabled && !(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now());
    return this.status();
  }

  connect() {
    this.connecting ??= this.open().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async open() {
    const s = await this.state();
    const base = s.resumeUrl ?? (await discord(this.env).call<{ url: string }>("GET", "/gateway/bot")).url;
    const res = await fetch(`${base.replace(/^wss:/, "https:")}/?v=10&encoding=json`, { headers: { Upgrade: "websocket" } });
    const ws = res.webSocket;
    if (!ws) throw new Error(`gateway upgrade failed: ${res.status}`);
    ws.accept();
    if (!(await this.state()).enabled) { ws.close(1000, "stopped"); return; } // stop() came in while we connected
    this.ws = ws;
    this.acked = true;
    ws.addEventListener("message", (ev) => {
      const p = JSON.parse(String(ev.data)) as Payload;
      // Control messages (hello, heartbeat ack/request, reconnect, invalid session) skip the event queue, so a
      // backlog of messages can never delay an ack into a false "zombie" reconnect.
      if (p.op !== 0) { if (this.ws === ws) this.ctx.waitUntil(this.onPayload(p)); return; }
      // In order, and only for the live socket: after a failure we resume from the last saved seq, so nothing
      // later from the old socket may move seq past the event that failed.
      this.chain = this.chain.then(() => (this.ws === ws ? this.onPayload(p) : undefined)).catch(async (err) => {
        // Retry by resuming (replays from the last saved seq), backing off. After 5 failures on the same event,
        // log it and move past it, so one bad event cannot block every message after it.
        this.stuck = this.stuck.seq === p.s ? { seq: p.s ?? -1, count: this.stuck.count + 1 } : { seq: p.s ?? -1, count: 1 };
        console.error(JSON.stringify({ at: "discord.gateway", outcome: "event_failed", seq: p.s, type: p.t, attempt: this.stuck.count, error: (err as Error)?.message?.slice(0, 200) }));
        if (this.stuck.count >= 5 && p.s != null) { await this.save({ seq: p.s }); this.stuck = { seq: -1, count: 0 }; return; }
        return this.reconnect(Math.min(60_000, 1000 * 2 ** this.stuck.count));
      });
      this.ctx.waitUntil(this.chain);
    });
    // Only the live socket's close counts: an old socket closing late must not drop the new one.
    ws.addEventListener("close", (ev) => { if (this.ws === ws) this.ctx.waitUntil(this.onClose(ev.code)); });
    // A safety alarm in case HELLO never arrives.
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }

  async onPayload(p: Payload) {
    switch (p.op) {
      case 10: { // HELLO
        this.interval = p.d.heartbeat_interval;
        const s = await this.state();
        if (s.sessionId && s.seq != null) this.send({ op: 6, d: { token: this.env.DISCORD_BOT_TOKEN, session_id: s.sessionId, seq: s.seq } });
        else this.send({ op: 2, d: { token: this.env.DISCORD_BOT_TOKEN, intents: INTENTS, properties: { os: "cloudflare", browser: "hallpass", device: "hallpass" } } });
        await this.ctx.storage.setAlarm(Date.now() + Math.floor(this.interval * Math.random())); // first beat is jittered, per Discord
        return;
      }
      case 11: this.acked = true; return;
      case 1: this.send({ op: 1, d: (await this.state()).seq ?? null }); return;
      case 7: return this.reconnect(); // Discord asks us to reconnect and resume
      case 9: // invalid session: resumable only if d is true
        if (!p.d) await this.save({ sessionId: undefined, resumeUrl: undefined, seq: null });
        return this.reconnect(1000 + Math.floor(Math.random() * 4000));
      case 0: return this.onDispatch(p);
    }
  }

  async onDispatch(p: Payload) {
    const d = p.d;
    if (p.t === "READY") await this.save({ sessionId: d.session_id, resumeUrl: d.resume_gateway_url });
    else if (p.t === "THREAD_CREATE" && d.parent_id) this.threads.set(d.id, d.parent_id);
    else if (p.t === "GUILD_CREATE") for (const t of d.threads ?? []) this.threads.set(t.id, t.parent_id);
    else if (p.t === "MESSAGE_CREATE") {
      const parsed0 = discord(this.env).parseMessage(d, "", "", undefined, this.env.DISCORD_APP_ID);
      if (parsed0 && d.guild_id && !(await this.isLinked(d.guild_id))) { if (p.s != null) await this.save({ seq: p.s }); return; }
      if (parsed0 && d.guild_id && !this.threads.has(d.channel_id)) {
        // Messages do not carry a thread's parent; ask once per channel and remember ("" = not a thread).
        // A failed lookup is not cached, so the next message asks again.
        const ch = await discord(this.env).call<{ type: number; parent_id?: string }>("GET", `/channels/${d.channel_id}`).catch(() => null);
        if (ch) this.threads.set(d.channel_id, [11, 12].includes(ch.type) && ch.parent_id ? ch.parent_id : "");
      }
      const parent = this.threads.get(d.channel_id) || undefined;
      const parsed = parsed0 && discord(this.env).parseMessage(d, crypto.randomUUID(), crypto.randomUUID(), parent, this.env.DISCORD_APP_ID);
      if (parsed) await ingest(this.env, parsed); // throws if D1 is down: seq is not saved, so a resume replays it
    } else if (p.t === "GUILD_MEMBER_UPDATE" && d.guild_id) {
      // Someone's roles changed: re-apply Hallpass roles on the next heartbeat (under a minute), not in 15.
      this.dirtyGuilds.add(d.guild_id);
    }
    if (p.s != null) await this.save({ seq: p.s }); // only after the event above is safely stored
  }

  async onClose(code: number) {
    this.ws = undefined;
    if (FATAL.has(code)) {
      await this.save({ enabled: false });
      console.error(JSON.stringify({ at: "discord.gateway", outcome: "fatal_close", code }));
      return;
    }
    if ((await this.state()).enabled) await this.ctx.storage.setAlarm(Date.now() + 1000 + Math.floor(Math.random() * 4000));
  }

  async reconnect(delayMs = 0) {
    this.ws?.close(4000, "reconnect");
    this.ws = undefined;
    await this.ctx.storage.setAlarm(Date.now() + delayMs);
  }

  // Heartbeat and supervisor. A missed ack means a zombie connection: drop it and resume. A failed connect
  // re-arms with backoff instead of throwing, so the supervisor never stops while enabled.
  async alarm() {
    if (!(await this.state()).enabled || !gatewayOn(this.env)) return;
    if (!this.ws) {
      try { await this.connect(); this.failures = 0; }
      catch (err) {
        this.failures++;
        console.error(JSON.stringify({ at: "discord.gateway", outcome: "connect_failed", attempt: this.failures, error: (err as Error)?.message?.slice(0, 200) }));
        await this.ctx.storage.setAlarm(Date.now() + Math.min(300_000, 2000 * 2 ** this.failures));
      }
      return;
    }
    for (const g of this.dirtyGuilds) {
      this.dirtyGuilds.delete(g);
      this.ctx.waitUntil(syncRoles(this.env, g).catch((err) => console.error(JSON.stringify({ at: "discord.gateway.sync", guildId: g, error: (err as Error)?.message?.slice(0, 200) }))));
    }
    if (!this.acked) { await this.reconnect(); return; }
    this.acked = false;
    this.send({ op: 1, d: (await this.state()).seq ?? null });
    await this.ctx.storage.setAlarm(Date.now() + this.interval);
  }
}
