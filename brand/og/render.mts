// Render share images (OG 1200x630, Twitter 1200x600, square 1080), the Discord banner and the
// Telegram class-group avatars from one template: headline beside a printed pass slip.
// satori lays out and outlines the text with the real fonts; sharp rasterizes. Usage: cd brand && pnpm og
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import satori from "satori";
import sharp from "sharp";

const root = new URL("../../", import.meta.url);
const outOg = new URL("apps/app/public/og/", root), outSocial = new URL("brand/social/", root), fontDir = new URL("brand/og/.fonts/", root);
for (const d of [outOg, outSocial, fontDir]) mkdirSync(d, { recursive: true });

const YELLOW = "#ffc41f", INK = "#151515", PAPER = "#fffdf4", PEN = "#d8261b", GO = "#17703f";

// Fonts: static TTFs from Google Fonts (an old user agent gets TTF instead of WOFF2), cached locally.
async function font(family: string, weight: number) {
  const file = new URL(`${family.replace(/ /g, "")}-${weight}.ttf`, fontDir);
  if (!existsSync(file)) {
    const css = await (await fetch(`https://fonts.googleapis.com/css2?family=${family.replace(/ /g, "+")}:wght@${weight}`, { headers: { "User-Agent": "Mozilla/4.0" } })).text();
    const url = css.match(/src: url\((.+?)\)/)?.[1];
    if (!url) throw new Error(`no TTF for ${family} ${weight}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`font download failed: ${res.status} ${url}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return { name: family, weight, data: readFileSync(file), style: "normal" as const };
}
const fonts = await Promise.all([font("Archivo", 800), font("IBM Plex Sans", 400), font("IBM Plex Sans", 600), font("IBM Plex Mono", 500)]);

// Minimal element helper for satori (it takes React-shaped objects).
type El = { type: string; props: Record<string, unknown> };
const h = (type: string, style: Record<string, unknown>, ...children: (El | string | false | null)[]): El =>
  ({ type, props: { style: { display: "flex", ...style }, children: children.filter((c) => c !== false && c !== null) } });

const markInner = readFileSync(new URL("brand/logo/mark.svg", root), "utf8");
const markImg = (size: number) => ({ type: "img", props: { src: `data:image/svg+xml;base64,${Buffer.from(markInner).toString("base64")}`, width: size, height: size } });

const lockup = (size: number) =>
  h("div", { alignItems: "center", gap: size * 0.25 }, markImg(size) as El,
    h("div", { fontFamily: "Archivo", fontWeight: 800, fontSize: size * 0.66, letterSpacing: -size * 0.016, color: INK }, "Hallpass"));

type Stamp = { word: string; color: string };
type Card = { slug: string; title: string; sub: string; slip: { head: string; rows: [string, string][]; stub: string; stamp?: Stamp } };

/** The pass slip: yellow-on-paper ticket with punched notches and a tear line, flat offset shadow. */
function slip(s: Card["slip"], w: number, bg: string) {
  const notch = 18;
  return h("div", { position: "relative", width: w, flexDirection: "column", background: PAPER, border: `4px solid ${INK}`, borderRadius: 16, boxShadow: `10px 10px 0 0 ${INK}`, transform: "rotate(2deg)" },
    h("div", { flexDirection: "column", padding: "28px 32px 22px" },
      h("div", { fontFamily: "Archivo", fontWeight: 800, fontSize: 40, letterSpacing: -1, color: INK, marginBottom: 18 }, s.head),
      ...s.rows.map(([k, v]) => h("div", { gap: 16, alignItems: "baseline", marginTop: 8 },
        h("div", { fontFamily: "IBM Plex Mono", fontSize: 16, letterSpacing: 1.5, color: "#4f4a40", width: 112, textTransform: "uppercase" }, k),
        h("div", { fontFamily: "IBM Plex Mono", fontSize: 22, color: INK, flex: 1 }, v)))),
    h("div", { position: "relative", height: 0, borderTop: `4px dashed ${INK}`, margin: `0 ${notch + 6}px` }),
    h("div", { position: "absolute", left: -notch - 4, bottom: 70 - notch, width: notch * 2, height: notch * 2, borderRadius: notch, background: bg, borderRight: `4px solid ${INK}` }),
    h("div", { position: "absolute", right: -notch - 4, bottom: 70 - notch, width: notch * 2, height: notch * 2, borderRadius: notch, background: bg, borderLeft: `4px solid ${INK}` }),
    h("div", { height: 70, padding: "0 32px", alignItems: "center", justifyContent: "space-between", fontFamily: "IBM Plex Mono", fontSize: 19, color: INK }, h("div", {}, s.stub), s.stamp ? null : h("div", {}, "#cor_8f2c1a")),
    s.stamp ? h("div", { position: "absolute", right: 18, bottom: 12, padding: "6px 14px", border: `5px solid ${s.stamp.color}`, borderRadius: 10, color: s.stamp.color, background: PAPER, fontFamily: "Archivo", fontWeight: 800, fontSize: 26, letterSpacing: 3, transform: "rotate(-7deg)" }, s.stamp.word.toUpperCase()) : null);
}

const cards: Card[] = [
  { slug: "home", title: "Nobody slips through the hallway.", sub: "A school operations agent that lives in your class's Telegram group. A person approves anything that matters.",
    slip: { head: "Hall pass", rows: [["Class", "7-B"], ["Work", "Fractions 4B"], ["Due", "Thu 09:00"], ["Status", "On it"]], stub: "Signed: K. Reddy" } },
  { slug: "how-it-works", title: "The model proposes. A person approves.", sub: "Plain code checks every action against the school's rules, and every step is traced.",
    slip: { head: "Proposal", rows: [["From", "Food chains.pdf"], ["Fields", "7 read, 2 asked"], ["Checked", "can(teacher, 7-B)"], ["Waits for", "Ms. Rao"]], stub: "Approved 10:14", stamp: { word: "Approved", color: GO } } },
  { slug: "teachers", title: "Forward the brief. Check it. Approve.", sub: "A live board shows who is stuck and on what, before the deadline does.",
    slip: { head: "Class board", rows: [["To mark", "4"], ["Stuck", "2 on Q9"], ["Thursday", "3 due, move?"], ["Briefing", "07:30 daily"]], stub: "7-B · Science", stamp: { word: "Needs you", color: PEN } } },
  { slug: "parents", title: "Your child's week, in your language.", sub: "One short note on Sunday. Only your own children. Quiet mode for exam weeks.",
    slip: { head: "Weekly note", rows: [["Child", "Aarav, 7-B"], ["Done", "3"], ["With teacher", "1"], ["Language", "Hindi"]], stub: "Sunday 19:30", stamp: { word: "Seen", color: INK } } },
  { slug: "tracker", title: "Who is where, and who can cover.", sub: "The school's own floor plan, live from check-ins and the timetable. Staff only.",
    slip: { head: "Cover slip", rows: [["Away", "V. Iyer, sick"], ["Period", "08:00, 8-A Maths"], ["Cover", "R. Das, free"], ["Why", "same subject"]], stub: "Checked in 4 min ago", stamp: { word: "Approved", color: GO } } },
  { slug: "security", title: "The wrong person sees nothing.", sub: "Role checks run outside the model. Parents see only their own children. Every action is traced.",
    slip: { head: "Request", rows: [["Asked", "Kabir's marks"], ["By", "unlinked parent"], ["Rule", "own child only"], ["Logged", "audit, 12:04"]], stub: "Refused politely", stamp: { word: "Denied", color: PEN } } },
];

const render = async (el: El, width: number, height: number) =>
  sharp(Buffer.from(await satori(el as never, { width, height, fonts }))).png({ compressionLevel: 9 }).toBuffer();

/** Landscape card: headline left, slip right. */
const landscape = (c: Card, width: number, height: number) =>
  h("div", { width, height, background: YELLOW, padding: "56px 64px", justifyContent: "space-between", alignItems: "center", gap: 48 },
    h("div", { flexDirection: "column", justifyContent: "space-between", height: "100%", flex: 1 },
      lockup(56),
      h("div", { flexDirection: "column" },
        h("div", { fontFamily: "Archivo", fontWeight: 800, fontSize: 68, lineHeight: 1, letterSpacing: -2, color: INK }, c.title),
        h("div", { fontFamily: "IBM Plex Sans", fontSize: 27, lineHeight: 1.35, color: INK, marginTop: 22, maxWidth: 560 }, c.sub))),
    slip(c.slip, 430, YELLOW));

/** Square card for WhatsApp shares: stacked. */
const square = (c: Card) =>
  h("div", { width: 1080, height: 1080, background: YELLOW, padding: 80, flexDirection: "column", justifyContent: "space-between" },
    lockup(72),
    h("div", { fontFamily: "Archivo", fontWeight: 800, fontSize: 92, lineHeight: 0.98, letterSpacing: -3, color: INK }, c.title),
    h("div", { justifyContent: "space-between", alignItems: "flex-end", gap: 48 },
      h("div", { fontFamily: "IBM Plex Sans", fontSize: 32, lineHeight: 1.35, color: INK, flex: 1 }, c.sub),
      slip({ ...c.slip, rows: c.slip.rows.slice(0, 3) }, 420, YELLOW)));

const written: string[] = [];
const out = async (url: URL, el: El, w: number, hgt: number) => { writeFileSync(url, await render(el, w, hgt)); written.push(url.pathname.split("/").slice(-2).join("/")); };

for (const c of cards) await out(new URL(`${c.slug}.png`, outOg), landscape(c, 1200, 630), 1200, 630);
await out(new URL("twitter.png", outOg), landscape(cards[0]!, 1200, 600), 1200, 600);
await out(new URL("square.png", outOg), square(cards[0]!), 1080, 1080);

// Discord server banner (960x540; Discord crops the top area behind the server name).
await out(new URL("discord-banner-960x540.png", outSocial),
  h("div", { width: 960, height: 540, background: YELLOW, padding: "0 64px", alignItems: "center", justifyContent: "space-between" },
    h("div", { flexDirection: "column", gap: 24 }, lockup(64),
      h("div", { fontFamily: "IBM Plex Sans", fontWeight: 600, fontSize: 28, color: INK, maxWidth: 420, lineHeight: 1.3 }, "Every assignment, every student, accounted for.")),
    slip({ ...cards[0]!.slip, stub: "Ms. Reddy" }, 360, YELLOW)), 960, 540);

// Telegram class-group photos (640 JPG): the slip with the class name, inside the round crop.
// Laid out at 512 and rendered at 1.25x so the type stays vector-sharp.
for (const cls of ["7-B", "8-A"]) {
  const svg = await satori(
    h("div", { width: 512, height: 512, background: YELLOW, alignItems: "center", justifyContent: "center" },
      h("div", { position: "relative", width: 300, height: 360, background: INK, borderRadius: 26, flexDirection: "column", alignItems: "center" },
        h("div", { marginTop: 70, fontFamily: "Archivo", fontWeight: 800, fontSize: 132, letterSpacing: -4, color: YELLOW }, cls),
        h("div", { position: "absolute", top: 250, left: 46, width: 208, borderTop: `8px dashed ${YELLOW}` }),
        // Punched notches at the tear line, as in the mark.
        h("div", { position: "absolute", top: 232, left: -22, width: 44, height: 44, borderRadius: 22, background: YELLOW }),
        h("div", { position: "absolute", top: 232, right: -22, width: 44, height: 44, borderRadius: 22, background: YELLOW }),
        h("div", { position: "absolute", top: 286, fontFamily: "IBM Plex Mono", fontSize: 30, color: YELLOW, letterSpacing: 3 }, "HALLPASS"))) as never, { width: 512, height: 512, fonts });
  const url = new URL(`telegram-group-${cls}-640.jpg`, outSocial);
  writeFileSync(url, await sharp(Buffer.from(svg), { density: 90 }).resize(640, 640).jpeg({ quality: 92, mozjpeg: true }).toBuffer());
  written.push(`social/${url.pathname.split("/").pop()}`);
}
console.log("written:\n " + written.join("\n "));
