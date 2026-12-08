"""Outline the "Hallpass" wordmark from Archivo (variable) at weight 800, tracked -2.5%.
Needs: pip install fonttools; the font from
https://github.com/google/fonts/raw/main/ofl/archivo/Archivo%5Bwdth%2Cwght%5D.ttf
Usage: python3 brand/logo/wordmark.py path/to/Archivo[wdth,wght].ttf > brand/logo/wordmark-path.json
Prints {"d": <svg path>, "width": <advance>, "capHeight", "xHeight", "upm", "bbox": [xMin, yMin, xMax, yMax]} in font units (y down, baseline 0)."""
import json, sys
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.boundsPen import BoundsPen

font = instantiateVariableFont(TTFont(sys.argv[1]), {"wght": 800, "wdth": 100})
upm = font["head"].unitsPerEm
cmap, glyphs, hmtx = font.getBestCmap(), font.getGlyphSet(), font["hmtx"]
TRACK = -0.025 * upm
x, parts = 0.0, []
bounds = BoundsPen(glyphs)
text = "Hallpass"
for i, ch in enumerate(text):
    name = cmap[ord(ch)]
    pen = SVGPathPen(glyphs)
    glyphs[name].draw(TransformPen(pen, (1, 0, 0, -1, x, 0)))  # flip y for SVG
    parts.append(pen.getCommands())
    glyphs[name].draw(TransformPen(bounds, (1, 0, 0, -1, x, 0)))
    x += hmtx[name][0] + (TRACK if i < len(text) - 1 else 0)
os2 = font["OS/2"]
print(json.dumps({"d": " ".join(parts), "width": round(x), "capHeight": os2.sCapHeight, "xHeight": os2.sxHeight, "upm": upm, "bbox": [round(v) for v in bounds.bounds]}))
