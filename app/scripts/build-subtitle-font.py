"""Builds fonts/LumexSubtitles.ttf, the desktop players' subtitle font, from fonts/Inter.ttf.

The look comes from the former Samsung TV app: Inter at font-weight 600. That TV's browser (Chromium 47)
could not select an instance of the variable font, so it drew Inter's default instance (Regular,
opsz 14) and faked the bold: Skia's FreeType backend runs FT_Outline_Embolden with em / 24 on each
glyph and keeps the Regular advances. libass in mpv cannot reproduce that (its own synthetic bold is
weaker), so this bakes the same outlines into a static font under its own family name.

Run from app/:  python scripts/build-subtitle-font.py   (needs: pip install fonttools freetype-py)
"""
import os
import sys
import tempfile

import freetype
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

FAMILY = "Lumex Subtitles"
# Skia: strength = FT_MulFix(units_per_EM, y_scale) / 24, i.e. em / 24 at any size.
EMBOLDEN_DIVISOR = 24

app_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
source = os.path.join(app_root, "fonts", "Inter.ttf")
target = os.path.join(app_root, "fonts", "LumexSubtitles.ttf")

regular = instancer.instantiateVariableFont(TTFont(source), {"wght": 400, "opsz": 14})
with tempfile.TemporaryDirectory() as tmp:
    regular_path = os.path.join(tmp, "regular.ttf")
    regular.save(regular_path)
    font = TTFont(regular_path)
    face = freetype.Face(regular_path)
    strength = round(font["head"].unitsPerEm / EMBOLDEN_DIVISOR)
    glyf = font["glyf"]
    order = font.getGlyphOrder()
    outlines = {}
    for gid, name in enumerate(order):
        # Unscaled and unhinted, in font units; FreeType also flattens composite glyphs here.
        face.load_glyph(gid, freetype.FT_LOAD_NO_SCALE | freetype.FT_LOAD_NO_HINTING)
        outline = face.glyph.outline
        pen = TTGlyphPen(None)
        if outline.n_contours:
            freetype.FT_Outline_Embolden(freetype.ctypes.byref(outline._FT_Outline), strength)
            points, tags, start = outline.points, outline.tags, 0
            for end in outline.contours:
                contour = [tuple(round(v) for v in p) for p in points[start:end + 1]]
                on_curve = [bool(t & 1) for t in tags[start:end + 1]]
                count = len(contour)
                first_on = next((i for i in range(count) if on_curve[i]), None)
                if first_on is None:
                    # All off-curve: TrueType implies on-curve midpoints.
                    pen.moveTo(tuple(round((a + b) / 2) for a, b in zip(contour[0], contour[-1])))
                    order_in_contour = range(count)
                else:
                    pen.moveTo(contour[first_on])
                    order_in_contour = [(first_on + i) % count for i in range(1, count + 1)]
                pending = []
                for i in order_in_contour:
                    if on_curve[i]:
                        if pending:
                            pen.qCurveTo(*pending, contour[i])
                            pending = []
                        else:
                            pen.lineTo(contour[i])
                    else:
                        pending.append(contour[i])
                if pending:
                    pen.qCurveTo(*pending, None)
                pen.closePath()
                start = end + 1
        outlines[name] = pen.glyph()
    for name, glyph in outlines.items():
        glyf[name] = glyph
    for name in order:
        glyf[name].recalcBounds(glyf)
    font["maxp"].recalc(font)
    for tag in ("fpgm", "prep", "cvt ", "gasp", "hdmx", "LTSH", "VDMX"):
        if tag in font:
            del font[tag]

    names = font["name"]
    for record in list(names.names):
        if record.nameID in (16, 17, 21, 22, 25):
            names.removeNames(nameID=record.nameID)
    postscript = FAMILY.replace(" ", "") + "-Regular"
    for name_id, value in ((1, FAMILY), (2, "Regular"), (3, postscript), (4, FAMILY), (6, postscript)):
        names.setName(value, name_id, 3, 1, 0x409)
        names.setName(value, name_id, 1, 0, 0)
    font["OS/2"].usWeightClass = 400
    # libass sizes each line, and the Dark background box around them, from the Windows metrics
    # (Inter: 2269 / 660, room for stacked accents). Tighter values keep the box close to the text;
    # 1800 still clears Å and the box padding covers descenders. Glyph scale changes with them, so
    # SUBTITLE_STYLE_ARGS' font size and spacing are fitted to these numbers.
    font["OS/2"].usWinAscent = 1800
    font["OS/2"].usWinDescent = 200
    font.save(target)

print(f"Wrote {os.path.relpath(target, app_root)} (embolden {strength} units)", file=sys.stderr)
