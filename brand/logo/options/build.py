"""Build the three logo directions and the comparison sheet.
Usage: python3 brand/logo/options/build.py   (reads brand/logo/wordmark-path.json, writes into brand/logo/options/)

Marks are drawn on a 64-unit grid so 16px = 4 units per pixel: every detail is >= 4 units wide."""
import json
from pathlib import Path

HERE = Path(__file__).parent
WM = json.loads((HERE.parent / "wordmark-path.json").read_text())
# Inlined so the sheet opens correctly when forwarded as a single file.
TOKENS = (HERE.parent.parent / "tokens.css").read_text()

YELLOW, INK, PEN, PAPER, WHITE = "#ffc41f", "#151515", "#d8261b", "#fffdf4", "#ffffff"

# ---- marks: (body colour, detail colour) -> inner SVG on a 64x64 grid -------------------------------

def slip(body, detail):
    # A hall pass slip: portrait ticket, punched notches at the tear line, perforation, a bold H.
    return f"""<path fill="{body}" d="M17 4H47A5 5 0 0 1 52 9V42A4 4 0 0 0 52 50V55A5 5 0 0 1 47 60H17A5 5 0 0 1 12 55V50A4 4 0 0 0 12 42V9A5 5 0 0 1 17 4Z"/>
<path fill="{detail}" d="M20 12h8v10h8V12h8v26h-8V29h-8v9h-8z"/>
<path stroke="{detail}" stroke-width="2.5" stroke-dasharray="4 3.333" d="M19 46H45"/>"""

def stamp(body, detail=None):
    # The approval stamp: a person signs off. Square rule and H, set at a hand-stamped angle.
    return f"""<g transform="rotate(-8 32 32)">
<rect x="9.5" y="9.5" width="45" height="45" rx="7" fill="none" stroke="{body}" stroke-width="5"/>
<path fill="{body}" d="M20 18h7.5v11h9V18H44v28h-7.5V35.5h-9V46H20z"/>
</g>"""

def door(body, detail):
    # The doorway: an arched door left ajar, light coming through. Leaving the room with permission.
    return f"""<path fill="{body}" d="M10 60V28A22 22 0 0 1 54 28V60Z"/>
<path fill="{detail}" d="M19 28.5L37 34V60H19Z"/>
<circle cx="32.5" cy="46" r="2.6" fill="{INK}"/>"""

OPTIONS = [
    ("a-slip", "A. The slip", slip,
     "The pass itself: a paper slip with the punched notches and tear line of a ticket stub. Reads as a permission you carry.",
     {"yellow": (INK, YELLOW), "white": (INK, YELLOW), "ink": (YELLOW, INK)}),
    ("b-stamp", "B. The stamp", stamp,
     "The approval stamp: a person signs off, the agent never does. Red pen on paper; ink on yellow, where red falls under 3:1.",
     {"yellow": (INK, None), "white": (PEN, None), "ink": (YELLOW, None)}),
    ("c-door", "C. The doorway", door,
     "An arched door left ajar with light through it: the hallway, a way out of the room. Warmest of the three, least literal.",
     {"yellow": (INK, YELLOW), "white": (INK, YELLOW), "ink": (PAPER, YELLOW)}),
]
BG = {"yellow": YELLOW, "white": WHITE, "ink": INK}
WORD = {"yellow": INK, "white": INK, "ink": PAPER}

def mark_svg(fn, cols, size=None, label="Hallpass"):
    s = f' width="{size}" height="{size}"' if size else ""
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"{s} role="img" aria-label="{label}">{fn(*cols)}</svg>'

X0, Y0, X1, Y1 = WM["bbox"]
def wordmark_svg(colour, height=None):
    w, h = X1 - X0, Y1 - Y0
    s = f' height="{height}" width="{round(height * w / h, 1)}"' if height else ""
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{X0} {Y0} {w} {h}"{s} role="img" aria-label="Hallpass"><path fill="{colour}" d="{WM["d"]}"/></svg>'

def lockup_svg(fn, cols, colour, height=None):
    # Mark 64 high; wordmark cap height 30, caps centred on the mark; gap 16 (about half the cap height).
    k = 30 / WM["capHeight"]
    gap, base = 16, 32 + 15
    width = 64 + gap + (X1 - X0) * k
    s = f' height="{height}" width="{round(height * width / 64, 1)}"' if height else ""
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width:.1f} 64"{s} role="img" aria-label="Hallpass">{fn(*cols)}'
            f'<g transform="translate({64 + gap - X0 * k:.2f} {base}) scale({k:.5f})"><path fill="{colour}" d="{WM["d"]}"/></g></svg>')

# ---- files ------------------------------------------------------------------------------------------
for slug, _, fn, _, ways in OPTIONS:
    d = HERE / slug
    d.mkdir(exist_ok=True)
    (d / "mark.svg").write_text(mark_svg(fn, ways["white"]) + "\n")
    (d / "mark-on-ink.svg").write_text(mark_svg(fn, ways["ink"]) + "\n")
    (d / "lockup.svg").write_text(lockup_svg(fn, ways["white"], INK) + "\n")
    (d / "lockup-on-ink.svg").write_text(lockup_svg(fn, ways["ink"], PAPER) + "\n")
(HERE / "wordmark.svg").write_text(wordmark_svg(INK) + "\n")
(HERE / "wordmark-on-ink.svg").write_text(wordmark_svg(PAPER) + "\n")

# ---- comparison sheet --------------------------------------------------------------------------------
def panel(fn, ways, bg):
    cols = ways[bg]
    sizes = "".join(f'<figure>{mark_svg(fn, cols, n)}<figcaption>{n}</figcaption></figure>' for n in (16, 32, 64))
    return f"""<div class="panel {bg}">
  <p class="bg-name">On {bg}</p>
  <div class="lockup">{lockup_svg(fn, cols, WORD[bg], 56)}</div>
  <div class="sizes">{sizes}</div>
  <figure class="big">{mark_svg(fn, cols, 512)}<figcaption>512</figcaption></figure>
</div>"""

def avatars(fn, ways):
    inner = fn(*ways["yellow"])
    a = f'<svg viewBox="0 0 64 64" width="128" height="128"><rect width="64" height="64" fill="{YELLOW}"/><g transform="translate(9.6 9.6) scale(.7)">{inner}</g></svg>'
    return f"""<div class="avatars">
  <figure><div class="discord">{a}</div><figcaption>Discord avatar (round crop)</figcaption></figure>
  <figure><div class="telegram">{a}</div><figcaption>Telegram avatar (square)</figcaption></figure>
  <figure class="chat"><div class="row"><div class="discord sm">{a}</div><p><b>Hallpass</b> <span>BOT</span><br>Diya is stuck on Q9. I've told Ms. Reddy.</p></div><figcaption>In a chat list, 40px</figcaption></figure>
</div>"""

sections = "".join(f"""
<section id="{slug}">
  <header><h2>{title}</h2><p>{why}</p></header>
  <div class="panels">{''.join(panel(fn, ways, bg) for bg in ("yellow", "white", "ink"))}</div>
  {avatars(fn, ways)}
</section>""" for slug, title, fn, why, ways in OPTIONS)

nav = "".join(f'<a href="#{s}">{t}</a>' for s, t, *_ in OPTIONS)
side = "".join(f'<figure>{mark_svg(fn, ways["white"], 64)}<figcaption>{t}</figcaption></figure>' for _, t, fn, _, ways in OPTIONS)

(HERE / "compare.html").write_text(f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hallpass logo directions</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wght@800&family=IBM+Plex+Mono:wght@500&family=IBM+Plex+Sans:wght@400;600&display=swap">
<style>
{TOKENS}
  body {{ margin: 0; background: var(--hp-paper); color: var(--hp-ink); font: 16px/1.5 var(--hp-font-text); }}
  main {{ max-width: 1720px; margin: 0 auto; padding: 40px 24px 96px; }}
  h1, h2 {{ font-family: var(--hp-font-display); font-weight: 800; letter-spacing: -0.02em; margin: 0; }}
  h1 {{ font-size: 44px; line-height: 1.05; }}
  h2 {{ font-size: 32px; }}
  .lede {{ max-width: 62ch; margin: 12px 0 0; }}
  nav {{ display: flex; gap: 8px; flex-wrap: wrap; margin: 20px 0 0; }}
  nav a {{ display: inline-flex; align-items: center; min-height: 44px; padding: 0 14px; border: 2px solid var(--hp-ink); border-radius: var(--hp-radius-sm); color: inherit; text-decoration: none; font-weight: 600; background: #fff; box-shadow: var(--hp-shadow-slip-sm); }}
  .side {{ display: flex; gap: 32px; margin: 28px 0 0; padding: 20px; border: 2px solid var(--hp-ink); background: #fff; border-radius: var(--hp-radius-md); width: fit-content; }}
  section {{ margin-top: 64px; padding-top: 32px; border-top: 2px solid var(--hp-ink); }}
  section header p {{ max-width: 70ch; margin: 6px 0 0; }}
  .panels {{ display: grid; grid-template-columns: repeat(3, minmax(560px, 1fr)); gap: 16px; margin-top: 20px; overflow-x: auto; padding-bottom: 6px; }}
  .panel {{ border: 2px solid var(--hp-ink); border-radius: var(--hp-radius-md); padding: 20px; }}
  .panel.yellow {{ background: {YELLOW}; }} .panel.white {{ background: {WHITE}; }} .panel.ink {{ background: {INK}; color: {PAPER}; }}
  .bg-name {{ margin: 0 0 16px; font: 500 12px/1 var(--hp-font-mono); text-transform: uppercase; letter-spacing: .12em; }}
  .sizes {{ display: flex; align-items: flex-end; gap: 28px; margin: 24px 0; }}
  figure {{ margin: 0; display: grid; justify-items: start; gap: 6px; }}
  figcaption {{ font: 12px var(--hp-font-mono); opacity: .8; }}
  .big svg {{ display: block; }}
  .avatars {{ display: flex; flex-wrap: wrap; gap: 40px; align-items: flex-start; margin-top: 24px; }}
  .discord svg {{ border-radius: 50%; display: block; }}
  .telegram svg {{ border-radius: 14px; display: block; }}
  .sm svg {{ width: 40px; height: 40px; }}
  .chat .row {{ display: flex; gap: 12px; align-items: center; background: #313338; color: #dbdee1; padding: 12px 16px; border-radius: 8px; }}
  .chat p {{ margin: 0; font-size: 14px; }} .chat span {{ font-size: 10px; background: #5865f2; color: #fff; padding: 1px 4px; border-radius: 3px; }}
</style></head>
<body><main>
  <h1>Hallpass logo: three directions</h1>
  <p class="lede">Each direction has a mark, the shared wordmark (Archivo 800, tracked -2.5%, outlined) and a lockup.
  Shown on yellow, white and ink at 16, 32, 64 and 512 px, and as the bot's avatar. CodeMongerrr picked <strong>A, the slip</strong>, on 8 December 2026; the final files are in <code>brand/logo/</code>.</p>
  <nav aria-label="Directions">{nav}</nav>
  <div class="side" aria-label="Side by side at 64 px">{side}</div>
  {sections}
</main></body></html>
""")
print("ok")
