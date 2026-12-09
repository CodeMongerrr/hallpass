// Point the bot at a URL and publish its command menus.
//   pnpm tsx scripts/telegram-setup.ts https://<tunnel>.trycloudflare.com
//   pnpm tsx scripts/telegram-setup.ts --info      (show current webhook, change nothing)
// Reads TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET from apps/app/.dev.vars, else .env.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = join(dirname(resolve(process.argv[1]!)), "..");
const file = [join(root, "apps/app/.dev.vars"), join(root, ".env")].find(existsSync);
const vars = Object.fromEntries((file ? readFileSync(file, "utf8") : "").split("\n")
  .map((l) => /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l)).filter(Boolean).map((m) => [m![1], m![2]!.replace(/^["']|["']$/g, "")]));
const env = (k: string) => process.env[k] ?? vars[k] ?? "";
const token = env("TELEGRAM_BOT_TOKEN"), secret = env("TELEGRAM_WEBHOOK_SECRET");
if (!token || !secret) throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET must be set");
if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret)) throw new Error("TELEGRAM_WEBHOOK_SECRET may only use A-Z, a-z, 0-9, _ and -");

async function call(method: string, params: object = {}) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params) });
  const body = (await res.json()) as { ok: boolean; result?: unknown; description?: string };
  if (!body.ok) throw new Error(`${method}: ${body.description}`);
  return body.result;
}

async function main() {
const arg = process.argv[2];
if (arg === "--info") {
  console.log(await call("getWebhookInfo"));
  return;
}
if (!arg?.startsWith("https://")) throw new Error("usage: telegram-setup.ts https://<public url>  (Telegram only calls HTTPS)");

const url = `${arg.replace(/\/+$/, "")}/webhooks/telegram`;
await call("setWebhook", {
  url, secret_token: secret, max_connections: 40, drop_pending_updates: false,
  // chat_member is not sent unless asked for by name; it is how we see people join a class group.
  allowed_updates: ["message", "edited_message", "callback_query", "my_chat_member", "chat_member"],
});

const cmd = (command: string, description: string) => ({ command, description });
const scopes: [object, ReturnType<typeof cmd>[]][] = [
  [{ type: "all_private_chats" }, [
    cmd("menu", "Show your Hallpass actions"),
    cmd("mywork", "What's due and what your teacher said"), cmd("stuck", "Tell your teacher you're stuck"), cmd("submit", "Hand in work"),
    cmd("status", "Class progress (teachers)"), cmd("here", "Check in to a room (teachers)"), cmd("cover", "Report an absence (teachers)"),
    cmd("digest", "This week for your child (parents)"), cmd("quiet", "Pause messages for a while (parents)"), cmd("start", "Link your account"),
    cmd("channels", "Where your messages go, or unlink this account"), cmd("briefing", "Today at school, and your daily briefing (staff)"),
    cmd("as", "Dev only: act as a test persona"),
  ]],
  [{ type: "all_group_chats" }, [cmd("mywork", "What's due for this class"), cmd("stuck", "Tell your teacher you're stuck")]],
  [{ type: "all_chat_administrators" }, [
    cmd("link", "Link this group to a class: /link <join code>"), cmd("assign", "Create an assignment for this class"),
    cmd("status", "Who's done, who's stuck"), cmd("mywork", "What's due for this class"),
  ]],
];
for (const [scope, commands] of scopes) await call("setMyCommands", { scope, commands });
// The menu button next to the chat box opens the web app (dashboards, attendance, doubts) inside Telegram.
await call("setChatMenuButton", { menu_button: { type: "web_app", text: "Open Hallpass", web_app: { url: arg.replace(/\/+$/, "") } } });

const info = (await call("getWebhookInfo")) as { url: string; pending_update_count: number; allowed_updates?: string[]; last_error_message?: string };
console.log(JSON.stringify({ url: info.url, pending: info.pending_update_count, allowed: info.allowed_updates, lastError: info.last_error_message ?? null }, null, 2));
}

main().catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
