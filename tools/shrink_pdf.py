#!/usr/bin/env python3
"""Shrink a Studio instructions PDF by downscaling its full-page renders.

    python3 tools/shrink_pdf.py in.pdf out.pdf --width 1600 --quality 70

Studio renders each page at twice the page size (2560 px for a 1280 pt page).
RGB images wider than --width are scaled down to it and re-encoded as JPEG. The
new JPEG is written into the image's own PDF object, so its color profile
(ICCBased), /Intent and /Interpolate stay as they were. An image is skipped if
it has any transparency (/SMask, /Mask, /ImageMask), is not 3-channel RGB, or
would not get smaller. Page content streams are not rewritten.
Needs PyMuPDF (fitz) and Pillow.

Used with the defaults (1600 px, quality 70) for Quantego-Two-1080_instructions.pdf
(45 MB -> 20 MB) and Quantego-Two-1024_v3_instructions.pdf (52 MB -> 21 MB).
"""
import argparse, io, os, sys
import fitz
from PIL import Image

ap = argparse.ArgumentParser(description=__doc__.split('\n')[1])
ap.add_argument('src'); ap.add_argument('out')
ap.add_argument('--width', type=int, default=1600)
ap.add_argument('--quality', type=int, default=70)
a = ap.parse_args()
if os.path.abspath(a.src) == os.path.abspath(a.out):
    sys.exit('write to a new file, then replace the original')

d = fitz.open(a.src)
done, kept = set(), 0
for page in d:
    for im in page.get_images(full=True):
        x, w = im[0], im[2]
        if x in done or w <= a.width:
            continue
        done.add(x)
        if any(d.xref_get_key(x, k)[0] != 'null' for k in ('SMask', 'Mask', 'ImageMask')):
            continue
        info = d.extract_image(x)
        if info.get('colorspace') != 3:
            continue
        pil = Image.open(io.BytesIO(info['image']))
        if pil.mode not in ('RGB', 'P'):
            continue  # e.g. Adobe CMYK/YCCK JPEGs, which Pillow would invert
        pil = pil.convert('RGB').resize((a.width, round(pil.height * a.width / pil.width)), Image.LANCZOS)
        buf = io.BytesIO()
        pil.save(buf, 'JPEG', quality=a.quality, optimize=True, progressive=True)
        jpeg = buf.getvalue()
        if len(jpeg) >= len(d.xref_stream_raw(x)):
            kept += 1
            continue
        d.update_stream(x, jpeg, compress=False)
        d.xref_set_key(x, 'Filter', '/DCTDecode')
        d.xref_set_key(x, 'DecodeParms', 'null')
        d.xref_set_key(x, 'Width', str(pil.width))
        d.xref_set_key(x, 'Height', str(pil.height))
        d.xref_set_key(x, 'BitsPerComponent', '8')
d.save(a.out, garbage=4, deflate=True)
print(f'{len(done) - kept} of {len(done)} wide images recompressed, {kept} kept (not smaller)')
