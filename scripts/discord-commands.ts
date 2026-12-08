// Register Hallpass slash commands in one server (guild commands update at once; global ones take up to an hour).
//   pnpm tsx scripts/discord-commands.ts [guildId]     (default: DISCORD_TEST_GUILD_ID)
// Reads DISCORD_APP_ID and DISCORD_BOT_TOKEN from apps/app/.dev.vars, else .env. PUT replaces the whole set.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = join(dirname(resolve(process.argv[1]!)), "..");
const file = [join(root, "apps/app/.dev.vars"), join(root, ".env")].find(existsSync);
const vars = Object.fromEntries((file ? readFileSync(file, "utf8") : "").split("\n")
  .map((l) => /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l)).filter(Boolean).map((m) => [m![1], m![2]!.replace(/^["']|["']$/g, "")]));
const env = (k: string) => process.env[k] ?? vars[k] ?? "";

const STRING = 3, ATTACHMENT = 11, SUB = 1;
const opt = (name: string, description: string, type = STRING, required = true) => ({ name, description, type, required });
export const COMMANDS = [
  { name: "Raise as doubt", type: 3 }, // right-click a message: Apps > Raise as doubt
  { name: "mywork", description: "What's due and what your teacher said" },
  { name: "channels", description: "Where your messages go, or unlink this account" },
  { name: "briefing", description: "Today at school, and your daily briefing (staff)" },
  { name: "stuck", description: "Tell your teacher you're stuck", options: [opt("what", "What are you stuck on?", STRING, false)] },
  { name: "submit", description: "Hand in work", options: [opt("file", "Photo, PDF, Word file or voice note", ATTACHMENT), opt("note", "Anything to add", STRING, false)] },
  { name: "here", description: "Check in to a room (teachers)", options: [opt("room", "Room name, e.g. Lab 2")] },
  { name: "cover", description: "Report an absence (teachers)", options: [opt("when", "today, tomorrow or a date", STRING, false)] },
  { name: "digest", description: "This week for your child (parents)" },
  { name: "quiet", description: "Pause messages for a while (parents)", options: [opt("days", "How many days", STRING, false)] },
  { name: "as", description: "Dev only: act as a test persona", options: [opt("persona", "teacher, student, parent, admin or me")] },
  { name: "link", description: "Link your Hallpass account with an invite code", options: [opt("code", "The code your school sent you")] },
  { name: "hallpass", description: "Server admin", default_member_permissions: "8", dm_permission: false,
    options: [{ name: "setup", description: "Build channels and roles from Hallpass classes", type: SUB }, { name: "sync", description: "Reapply roles from Hallpass", type: SUB }] },
];

async function main() {
  const app = env("DISCORD_APP_ID"), token = env("DISCORD_BOT_TOKEN"), guild = process.argv[2] ?? env("DISCORD_TEST_GUILD_ID");
  if (!app || !token || !/^\d+$/.test(guild)) throw new Error("need DISCORD_APP_ID, DISCORD_BOT_TOKEN and a guild id");
  const res = await fetch(`https://discord.com/api/v10/applications/${app}/guilds/${guild}/commands`, {
    method: "PUT", headers: { authorization: `Bot ${token}`, "content-type": "application/json" }, body: JSON.stringify(COMMANDS),
  });
  const body = (await res.json()) as { name: string }[] | { message: string };
  if (!res.ok) throw new Error(`register: ${res.status} ${(body as { message: string }).message}`);
  console.log(`registered in guild ${guild}: ${(body as { name: string }[]).map((c) => "/" + c.name).join(" ")}`);
}
main().catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
