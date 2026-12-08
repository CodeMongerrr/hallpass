// The clock, without cron triggers (the free plan's 5 per account are taken). One Ticker per environment holds an
// alarm for the next minute boundary. Each alarm re-arms first, then runs that minute's jobs, so a job that throws
// or hangs can't stop the clock. Any request to the Worker calls ensure(), so a lost alarm comes back by itself.
import { DurableObject } from "cloudflare:workers";
import { MINUTE, QUARTER, runTick } from "./tick";

type State = { next?: number; lastQuarter?: number; stopped?: boolean };
const nextMinute = (t: number) => Math.floor(t / MINUTE) * MINUTE + MINUTE;

export class Ticker extends DurableObject<Env> {
  private async state(): Promise<State> { return (await this.ctx.storage.get<State>("state")) ?? {}; }
  private async save(patch: Partial<State>) { await this.ctx.storage.put("state", { ...(await this.state()), ...patch }); }
  private async arm(at: number) { await this.ctx.storage.setAlarm(at); await this.save({ next: at }); }

  // Idempotent: arms the next minute only if nothing is armed and no one stopped the clock.
  async ensure() {
    const s = await this.state();
    if (!s.stopped && !(await this.ctx.storage.getAlarm())) await this.arm(nextMinute(Date.now()));
    return this.status();
  }
  async status() {
    const s = await this.state(), alarm = await this.ctx.storage.getAlarm();
    return { stopped: !!s.stopped, nextAlarm: alarm ? new Date(alarm).toISOString() : null, lastQuarter: s.lastQuarter ? new Date(s.lastQuarter).toISOString() : null };
  }
  // stop() survives the self-healing ensure(); start() undoes it.
  async stop() { await this.save({ stopped: true }); await this.ctx.storage.deleteAlarm(); return this.status(); }
  async start() { await this.save({ stopped: false }); return this.ensure(); }

  async alarm() {
    const s = await this.state();
    if (s.stopped) return;
    // The minute this alarm was for: its planned time, not when it fired (alarms can run a little late).
    const now = Math.floor((s.next ?? Date.now()) / MINUTE) * MINUTE;
    await this.arm(nextMinute(Date.now())); // first, so nothing below can stop the clock
    // Quarter-hour jobs run once per quarter: on the :00/:15/:30/:45 tick, or the first tick after it if that one
    // was missed, so a late or dropped alarm never skips a quarter.
    const quarterStart = Math.floor(now / QUARTER) * QUARTER;
    const quarter = (s.lastQuarter ?? 0) < quarterStart;
    if (quarter) await this.save({ lastQuarter: quarterStart });
    // Never throw: Cloudflare retries a failed alarm handler, which would run this minute's jobs twice.
    try { await runTick(this.env, now, quarter); }
    catch (err) { console.error(JSON.stringify({ at: "ticker", minute: new Date(now).toISOString(), error: String(err).slice(0, 200) })); }
  }
}
