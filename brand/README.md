# Hallpass brand

Logo: **the slip** (direction A, picked by CodeMongerrr on 8 Dec 2026). Guide: open `brand/index.html`.
Rebuild everything: `cd brand && pnpm install --ignore-workspace && pnpm all` (tokens, icons, share images).

## Assets

| File | Size | Used for |
|---|---|---|
| `logo/mark.svg`, `logo/mark-on-ink.svg` | vector, 64 grid | The mark. Ink slip on light, yellow slip on ink. Min 16 px. |
| `logo/lockup.svg`, `logo/lockup-on-ink.svg` | vector | Mark + wordmark. Min 24 px tall. |
| `logo/wordmark.svg`, `logo/wordmark-on-ink.svg` | vector | "Hallpass", Archivo 800, tracked -2.5%, outlined. |
| `social/discord-bot-avatar-1024.png` | 1024 PNG | Discord bot avatar (round crop). |
| `social/discord-server-icon-1024.png` | 1024 PNG | Discord server icon (inverse: yellow slip on ink). |
| `social/discord-banner-960x540.png` | 960x540 PNG | Discord server banner (needs server Boost level 2). |
| `social/telegram-bot-photo-640.jpg` | 640 JPG | @hallpass_aibot profile photo via BotFather `/setuserpic`. Slip inside the centre 70%. |
| `social/telegram-group-7-B-640.jpg`, `social/telegram-group-8-A-640.jpg` | 640 JPG | Telegram class group photos. New class: add it to the list in `og/render.mts`. |
| `../apps/app/public/favicon.svg` | vector | Browser tab; flips to a yellow slip in dark tab bars. |
| `../apps/app/public/favicon.ico` | 16/32/48 | Older browsers, `/favicon.ico` requests. |
| `../apps/app/public/apple-touch-icon.png` | 180 PNG | iOS home screen. |
| `../apps/app/public/icon-192.png`, `icon-512.png` | PNG | PWA install icons. |
| `../apps/app/public/icon-maskable-512.png` | 512 PNG | Android adaptive icon; mark inside the 60% safe zone. |
| `../apps/app/public/manifest.webmanifest` | | PWA manifest. |
| `../apps/app/public/og/home.png` | 1200x630 | Default link preview (`og:image` in `apps/app/index.html`). |
| `../apps/app/public/og/how-it-works.png`, `teachers.png`, `parents.png`, `tracker.png`, `security.png` | 1200x630 | Link previews for those pages and posts. |
| `../apps/app/public/og/twitter.png` | 1200x600 | `twitter:image`. |
| `../apps/app/public/og/square.png` | 1080x1080 | WhatsApp and Instagram shares. |

## Tokens

`tokens.json` is the source. `node tokens.build.mjs` writes `tokens.css` and fails if any text colour misses 4.5:1.
The app imports `tokens.css` in `apps/app/src/index.css` and maps it with Tailwind `@theme inline`.

## Sources

- `logo/wordmark.py` outlines the wordmark from Archivo (variable font, instanced at 800).
- `logo/options/build.py` draws the three directions and `logo/options/compare.html`.
- `icons.mts` renders the mark-only icons with sharp; `og/render.mts` renders cards and group photos with satori + sharp
  (fonts fetched from Google Fonts into `og/.fonts/`, not committed).
