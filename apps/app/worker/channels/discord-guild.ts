// /hallpass setup builds a school's Discord server from Hallpass classes; role sync keeps Discord roles equal to
// Hallpass data. Both are re-runnable: what exists is adopted (by stored id, else by name), never deleted.
import { ForbiddenError } from "@hallpass/core";
import { Discord, PERM } from "@hallpass/channels";
import { actsAs } from "./persona";

export const discord = (env: Env) => new Discord(env.DISCORD_BOT_TOKEN, env.DISCORD_APP_ID, env.DISCORD_PUBLIC_KEY);

type Layout = Record<string, string>; // our key -> Discord id
type Overwrite = { id: string; type: 0 | 1; allow: string; deny: string };
const p = (...bits: bigint[]) => bits.reduce((a, b) => a | b, 0n).toString();
const READ = p(PERM.VIEW_CHANNEL, PERM.READ_MESSAGE_HISTORY);
const WRITE = p(PERM.VIEW_CHANNEL, PERM.READ_MESSAGE_HISTORY, PERM.SEND_MESSAGES, PERM.SEND_MESSAGES_IN_THREADS, PERM.CREATE_PUBLIC_THREADS, PERM.CONNECT);
const BOT = p(BigInt(WRITE), PERM.MANAGE_MESSAGES); // the bot also removes a student's file posted in a class channel
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

type Cls = { id: string; name: string; grade: string };

// The whole server, as data. Visibility is by overwrite: @everyone sees only #start-here.
export function plan(guildId: string, botId: string, classes: Cls[]) {
  const roles: { key: string; name: string; color?: number; hoist?: boolean }[] = [
    { key: "role:admin", name: "Admin", color: 0x1f2937, hoist: true },
    { key: "role:teacher", name: "Teacher", color: 0xf5c518, hoist: true },
    { key: "role:unverified", name: "Unverified" },
    ...classes.flatMap((c) => [
      { key: `role:teacher:${c.id}`, name: `Teacher · ${c.name}` },
      { key: `role:student:${c.id}`, name: `Student · ${c.name}` },
      { key: `role:parent:${c.id}`, name: `Parent · ${c.name}`, color: 0x9ca3af, hoist: true },
    ]),
  ];
  // Overwrites name roles by key; resolved to ids once roles exist.
  type O = [key: string, allow: string];
  const hidden = (...grants: O[]): O[] => [["@everyone", "deny"], ["@bot", WRITE], ["role:admin", WRITE], ...grants];
  const channels: { key: string; name: string; type: 0 | 2 | 4 | 15; parent?: string; o: O[] }[] = [
    { key: "cat:welcome", name: "WELCOME", type: 4, o: [["@bot", WRITE]] },
    { key: "chan:start-here", name: "start-here", type: 0, parent: "cat:welcome", o: [["@everyone", READ], ["@bot", WRITE]] },
    { key: "chan:announcements", name: "announcements", type: 0, parent: "cat:welcome",
      o: hidden(["role:teacher", READ], ...classes.flatMap((c): O[] => [[`role:student:${c.id}`, READ], [`role:parent:${c.id}`, READ]])) },
  ];
  for (const grade of [...new Set(classes.map((c) => c.grade))]) {
    const cat = `cat:grade:${grade}`;
    const inGrade = classes.filter((c) => c.grade === grade);
    channels.push({ key: cat, name: grade.toUpperCase(), type: 4, o: hidden(...inGrade.flatMap((c): O[] => [[`role:teacher:${c.id}`, READ], [`role:student:${c.id}`, READ]])) });
    for (const c of inGrade) {
      const t = `role:teacher:${c.id}`, s = `role:student:${c.id}`, pr = `role:parent:${c.id}`, n = slug(c.name);
      channels.push(
        { key: `chan:${c.id}:announcements`, name: `${n}-announcements`, type: 0, parent: cat, o: hidden([t, WRITE], [s, READ], [pr, READ]) },
        { key: `chan:${c.id}:classroom`, name: `${n}-classroom`, type: 0, parent: cat, o: hidden([t, WRITE], [s, WRITE]) },
        { key: `chan:${c.id}:assignments`, name: `${n}-assignments`, type: 15, parent: cat, o: hidden([t, WRITE], [s, WRITE]) },
        { key: `chan:${c.id}:study`, name: `${c.name.replace("-", "")} study room`, type: 2, parent: cat, o: hidden([t, WRITE], [s, WRITE]) },
      );
    }
  }
  channels.push({ key: "cat:parents", name: "PARENTS", type: 4, o: hidden(...classes.map((c): O => [`role:parent:${c.id}`, READ])) });
  for (const c of classes) channels.push({ key: `chan:${c.id}:parents`, name: `parents-${slug(c.name)}`, type: 0, parent: "cat:parents", o: hidden([`role:teacher:${c.id}`, WRITE], [`role:parent:${c.id}`, READ]) });
  channels.push({ key: "cat:staff", name: "STAFF", type: 4, o: hidden(["role:teacher", WRITE]) });
  for (const n of ["staff-room", "approvals", "cover-desk", "where-is"]) channels.push({ key: `chan:${n}`, name: n, type: 0, parent: "cat:staff", o: hidden(["role:teacher", WRITE]) });
  channels.push({ key: "cat:admin", name: "ADMIN", type: 4, o: hidden() });
  channels.push({ key: "chan:hallpass-log", name: "hallpass-log", type: 0, parent: "cat:admin", o: hidden() });

  const resolve = (layout: Layout, o: O[]): Overwrite[] => o.map(([k, allow]) => {
    if (k === "@everyone") return { id: guildId, type: 0, allow: allow === "deny" ? "0" : allow, deny: allow === "deny" ? READ : "0" };
    if (k === "@bot") return { id: botId, type: 1, allow: allow === WRITE ? BOT : allow, deny: "0" };
    return { id: layout[k]!, type: 0, allow, deny: "0" };
  });
  return { roles, channels, resolve };
}

export async function setupGuild(env: Env, guildId: string, schoolId: string, by: string) {
  const d = discord(env);
  const row = await env.DB.prepare(`SELECT school_id, layout FROM discord_guilds WHERE guild_id = ?`).bind(guildId).first<{ school_id: string; layout: string }>();
  if (row && row.school_id !== schoolId) throw new ForbiddenError("guild_bound_to_other_school");
  const layout: Layout = row ? JSON.parse(row.layout) : {};
  const classes = (await env.DB.prepare(`SELECT c.id, c.name, g.name AS grade FROM classes c JOIN grades g ON g.id = c.grade_id AND g.school_id = c.school_id
    WHERE c.school_id = ? ORDER BY g.name, c.name`).bind(schoolId).all<Cls>()).results;
  const spec = plan(guildId, env.DISCORD_APP_ID, classes);
  let created = 0;

  const roles = await d.call<{ id: string; name: string }[]>("GET", `/guilds/${guildId}/roles`);
  for (const r of spec.roles) {
    const found = roles.find((x) => x.id === layout[r.key]) ?? roles.find((x) => x.name === r.name);
    if (found) {
      // An adopted role may have been made by hand with powers; ours carry none (access is by channel overwrites).
      // A role above the bot fails here with 403, which stops setup rather than adopting it.
      await d.call("PATCH", `/guilds/${guildId}/roles/${found.id}`, { permissions: "0" });
      layout[r.key] = found.id;
      continue;
    }
    layout[r.key] = (await d.call<{ id: string }>("POST", `/guilds/${guildId}/roles`, { name: r.name, color: r.color ?? 0, hoist: !!r.hoist, permissions: "0", mentionable: false })).id;
    created++;
  }
  const chans = await d.call<{ id: string; name: string; parent_id?: string | null }[]>("GET", `/guilds/${guildId}/channels`);
  for (const c of spec.channels) {
    const parent = c.parent ? layout[c.parent] : undefined;
    const body = { name: c.name, type: c.type, parent_id: parent ?? null, permission_overwrites: spec.resolve(layout, c.o) };
    const found = chans.find((x) => x.id === layout[c.key]) ?? chans.find((x) => x.name === c.name && (x.parent_id ?? undefined) === parent);
    if (found) { await d.call("PATCH", `/channels/${found.id}`, { parent_id: body.parent_id, permission_overwrites: body.permission_overwrites }); layout[c.key] = found.id; }
    else { layout[c.key] = (await d.call<{ id: string }>("POST", `/guilds/${guildId}/channels`, body)).id; created++; }
  }

  const now = Date.now();
  // Class channels map to their class, so messages and commands there know the class from the link.
  const classChats = classes.flatMap((c) => ["announcements", "classroom", "assignments"].map((k) => env.DB.prepare(
    `INSERT INTO class_chats (channel, chat_id, school_id, class_id, is_forum, linked_by, created_at) VALUES ('discord', ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  ).bind(layout[`chan:${c.id}:${k}`]!, schoolId, c.id, k === "assignments" ? 1 : 0, by, now)));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO discord_guilds (guild_id, school_id, layout, linked_by, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(guild_id) DO UPDATE SET layout = excluded.layout WHERE discord_guilds.school_id = excluded.school_id`).bind(guildId, schoolId, JSON.stringify(layout), by, now),
    ...classChats,
    env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at)
      VALUES (?, ?, ?, ?, 'user', 'discord.setup', 'discord_guild', ?, 'ok', ?, ?)`).bind(crypto.randomUUID(), schoolId, `discord:setup:${now}`, by, guildId, JSON.stringify({ created }), now),
  ]);
  return { created, classes: classes.length };
}

type Member = { user: { id: string; bot?: boolean }; roles: string[] };

// Hallpass owns roles: Discord roles we manage are set from Hallpass data; anything added by hand is removed and audited.
export async function syncRoles(env: Env, guildId: string) {
  const g = await env.DB.prepare(`SELECT school_id AS schoolId, layout FROM discord_guilds WHERE guild_id = ?`).bind(guildId).first<{ schoolId: string; layout: string }>();
  if (!g) return { added: 0, removed: 0 };
  const layout: Layout = JSON.parse(g.layout);
  const managed = new Set(Object.entries(layout).filter(([k]) => k.startsWith("role:")).map(([, v]) => v));
  const d = discord(env);
  const owner = (await d.call<{ owner_id: string }>("GET", `/guilds/${guildId}`)).owner_id;

  const members: Member[] = [];
  for (let after = "0"; ;) {
    const page = await d.call<Member[]>("GET", `/guilds/${guildId}/members?limit=1000&after=${after}`);
    members.push(...page);
    if (page.length < 1000) break;
    after = page.at(-1)!.user.id;
  }
  // Only people linked at this guild's school count; a link at another school makes you Unverified here.
  const people = (await env.DB.prepare(
    `SELECT ci.channel_user_id AS did, u.id, u.role,
       (SELECT json_group_array(class_id) FROM teacher_classes WHERE teacher_id = u.id AND school_id = u.school_id) AS teaches,
       (SELECT class_id FROM students WHERE user_id = u.id AND school_id = u.school_id) AS ownClass,
       (SELECT json_group_array(s.class_id) FROM student_guardians sg JOIN students s ON s.id = sg.student_id
          WHERE sg.guardian_id = u.id AND sg.school_id = u.school_id AND sg.opted_in_at IS NOT NULL) AS childClasses
     FROM channel_identities ci JOIN users u ON u.id = ${actsAs(env)} AND u.school_id = ci.school_id
     WHERE ci.channel = 'discord' AND ci.school_id = ?`,
  ).bind(g.schoolId).all<{ did: string; id: string; role: string; teaches: string; ownClass: string | null; childClasses: string }>()).results;
  const byDiscord = new Map(people.map((x) => [x.did, x]));

  const want = (did: string): string[] => {
    const x = byDiscord.get(did);
    if (!x) return ["role:unverified"];
    if (x.role === "admin") return ["role:admin"];
    if (x.role === "teacher") return ["role:teacher", ...(JSON.parse(x.teaches) as string[]).map((c) => `role:teacher:${c}`)];
    if (x.role === "student") return x.ownClass ? [`role:student:${x.ownClass}`] : ["role:unverified"];
    return (JSON.parse(x.childClasses) as string[]).map((c) => `role:parent:${c}`);
  };

  let added = 0, removed = 0;
  const now = Date.now();
  for (const m of members) {
    if (m.user.bot || m.user.id === owner) continue; // the owner outranks the bot; bots are not people
    const desired = new Set(want(m.user.id).map((k) => layout[k]).filter(Boolean) as string[]);
    const has = new Set(m.roles.filter((r) => managed.has(r)));
    const add = [...desired].filter((r) => !has.has(r)), drop = [...has].filter((r) => !desired.has(r));
    if (!add.length && !drop.length) continue;
    // One call per member with the full list; roles Hallpass does not manage are kept as they are.
    await d.call("PATCH", `/guilds/${guildId}/members/${m.user.id}`, { roles: [...m.roles.filter((r) => !managed.has(r)), ...desired] });
    added += add.length;
    for (const r of drop) {
      removed++;
      await env.DB.prepare(`INSERT INTO audit_events (id, school_id, correlation_id, actor_kind, action, resource_kind, resource_id, outcome, detail, created_at)
        VALUES (?, ?, ?, 'system', 'discord.role_reverted', 'discord_member', ?, 'ok', ?, ?)`)
        .bind(crypto.randomUUID(), g.schoolId, `discord:sync:${now}`, m.user.id, JSON.stringify({ roleId: r, linkedUserId: byDiscord.get(m.user.id)?.id ?? null }), now).run();
    }
  }
  await env.DB.prepare(`UPDATE discord_guilds SET synced_at = ? WHERE guild_id = ?`).bind(now, guildId).run();
  return { added, removed };
}

export async function syncAllGuilds(env: Env) {
  const gs = (await env.DB.prepare(`SELECT guild_id FROM discord_guilds`).all<{ guild_id: string }>()).results;
  for (const g of gs) {
    try { await syncRoles(env, g.guild_id); }
    catch (err) { console.error(JSON.stringify({ at: "discord.sync", guildId: g.guild_id, error: (err as Error)?.message?.slice(0, 200) })); }
  }
}
