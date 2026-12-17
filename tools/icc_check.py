"""What LittleCMS, through Pillow, makes of an ICC conversion, to check Folio's own against.

Usage: icc_check.py <source.icc> <target.icc> <intent> <bpc 0|1> < colors.json

Reads {"colors": [[...], ...]} with values from 0 to 255, and writes the converted colors as JSON. FOLIO_PYDEPS
adds a folder where Python looks for Pillow.
"""
import json
import os
import sys

if os.environ.get("FOLIO_PYDEPS"):
    sys.path.insert(0, os.environ["FOLIO_PYDEPS"])

from PIL import Image, ImageCms  # noqa: E402

MODES = {"GRAY": "L", "RGB ": "RGB", "RGB": "RGB", "CMYK": "CMYK", "Lab ": "LAB", "LAB": "LAB"}
INTENTS = {
    "perceptual": ImageCms.Intent.PERCEPTUAL,
    "relative": ImageCms.Intent.RELATIVE_COLORIMETRIC,
    "saturation": ImageCms.Intent.SATURATION,
    "absolute": ImageCms.Intent.ABSOLUTE_COLORIMETRIC,
}


def mode_of(profile) -> str:
    return MODES[profile.profile.xcolor_space.strip() if profile.profile.xcolor_space.strip() in MODES else profile.profile.xcolor_space]


def main() -> int:
    source, target, intent, bpc = sys.argv[1:5]
    a, b = ImageCms.getOpenProfile(source), ImageCms.getOpenProfile(target)
    colors = json.load(sys.stdin)["colors"]
    mode_in, mode_out = mode_of(a), mode_of(b)
    # Going through whole pixels lets LittleCMS run the way it does for pictures, with its own optimizing off.
    flags = ImageCms.Flags.NOOPTIMIZE
    if bpc == "1":
        flags |= ImageCms.Flags.BLACKPOINTCOMPENSATION
    transform = ImageCms.buildTransform(a, b, mode_in, mode_out, INTENTS[intent], flags=flags)
    image = Image.new(mode_in, (len(colors), 1))
    for i, c in enumerate(colors):
        image.putpixel((i, 0), tuple(c) if len(c) > 1 else c[0])
    out = ImageCms.applyTransform(image, transform)
    result = []
    for i in range(len(colors)):
        pixel = out.getpixel((i, 0))
        result.append(list(pixel) if isinstance(pixel, tuple) else [pixel])
    json.dump({"colors": result}, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
