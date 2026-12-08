// Render every icon that is just the mark: favicons, PWA icons, bot avatar, Discord server icon.
// Source of truth is brand/logo/mark.svg. Usage: cd brand && pnpm icons
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import sharp from "sharp";

const root = new URL("..", import.meta.url);
const pub = new URL("apps/app/public/", root);
const social = new URL("brand/social/", root);
mkdirSync(social, { recursive: true });

const YELLOW = "#ffc41f", INK = "#151515";
// The mark's inner shapes on its 64 grid (strip the outer <svg>).
const inner = readFileSync(new URL("brand/logo/mark.svg", root), "utf8").replace(/^<svg[^>]*>|<\/svg>\s*$/g, "");
const innerOnInk = readFileSync(new URL("brand/logo/mark-on-ink.svg", root), "utf8").replace(/^<svg[^>]*>|<\/svg>\s*$/g, "");

/** A square tile: background, optional corner radius (fraction), mark scaled to `scale` of the tile. */
const tile = (size: number, { bg, scale, radius = 0, art = inner }: { bg?: string; scale: number; radius?: number; art?: string }) => {
  const off = (64 - 64 * scale) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">
${bg ? `<rect width="64" height="64" rx="${64 * radius}" fill="${bg}"/>` : ""}
<g transform="translate(${off} ${off}) scale(${scale})">${art}</g></svg>`;
};
const png = (svg: string) => sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();
const jpg = (svg: string) => sharp(Buffer.from(svg)).flatten({ background: YELLOW }).jpeg({ quality: 92, mozjpeg: true }).toBuffer();

// ICO with embedded PNGs (supported by every browser that still asks for /favicon.ico).
function ico(images: { size: number; data: Buffer }[]) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, e); head.writeUInt8(size >= 256 ? 0 : size, e + 1);
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8); head.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.data)]);
}

// Browser tab: the slip as drawn, flipped to a yellow slip in dark tab bars.
writeFileSync(new URL("favicon.svg", pub), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
<style>.b{fill:${INK}}.d{fill:${YELLOW}}.p{stroke:${YELLOW}}@media (prefers-color-scheme:dark){.b{fill:${YELLOW}}.d{fill:${INK}}.p{stroke:${INK}}}</style>
${inner.replace(`fill="${INK}"`, 'class="b"').replace(`fill="${YELLOW}"`, 'class="d"').replace(`stroke="${YELLOW}"`, 'class="p"')}</svg>\n`);

const icoSizes = [16, 32, 48];
writeFileSync(new URL("favicon.ico", pub), ico(await Promise.all(icoSizes.map(async (size) => ({ size, data: await png(tile(size, { scale: 1.1 })) })))));

const jobs: [URL, string][] = [
  // iOS rounds the corners itself, so the tile is full-bleed.
  [new URL("apple-touch-icon.png", pub), tile(180, { bg: YELLOW, scale: 0.72 })],
  [new URL("icon-192.png", pub), tile(192, { bg: YELLOW, scale: 0.72, radius: 0.2 })],
  [new URL("icon-512.png", pub), tile(512, { bg: YELLOW, scale: 0.72, radius: 0.2 })],
  // Maskable: launchers crop to any shape inside the central 80%; the mark stays inside 60%.
  [new URL("icon-maskable-512.png", pub), tile(512, { bg: YELLOW, scale: 0.6 })],
  // Discord bot avatar (round crop; the slip's corners stay inside the circle).
  [new URL("discord-bot-avatar-1024.png", social), tile(1024, { bg: YELLOW, scale: 0.68 })],
  // Discord server icon: the inverse, so the server and the bot are told apart in the sidebar.
  [new URL("discord-server-icon-1024.png", social), tile(1024, { bg: INK, scale: 0.68, art: innerOnInk })],
];
for (const [url, svg] of jobs) writeFileSync(url, await png(svg));
// Telegram bot photo: JPG, shown as a circle; at 0.6 the whole slip sits inside the centre 70%.
writeFileSync(new URL("telegram-bot-photo-640.jpg", social), await jpg(tile(640, { bg: YELLOW, scale: 0.6 })));

writeFileSync(new URL("manifest.webmanifest", pub), JSON.stringify({
  name: "Hallpass", short_name: "Hallpass", start_url: "/app", display: "standalone",
  background_color: "#fffdf4", theme_color: YELLOW,
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
}, null, 2) + "\n");
console.log(`icons written: favicon.svg, favicon.ico (${icoSizes.join("/")}), ${jobs.length} PNGs, 1 JPG, manifest`);
