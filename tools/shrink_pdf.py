#!/usr/bin/env python3
"""Shrink a Studio instructions PDF by downscaling its full-page renders.

    python3 tools/shrink_pdf.py in.pdf out.pdf 1600 70

Images wider than the given width (Studio renders pages at 2560 px) are scaled
down to it and re-encoded as JPEG at the given quality; images with a
transparency mask and smaller images stay as they are. Text and vector content
are untouched. Needs PyMuPDF (fitz) and Pillow.
Used for Quantego-Two-1080_instructions.pdf: 1600 px, quality 70, 45 MB -> 20 MB.
"""
import fitz, io, sys
from PIL import Image
src, out, maxw, q = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
d = fitz.open(src)
done = set()
for p in d:
    for im in p.get_images(full=True):
        x, smask, w = im[0], im[1], im[2]
        if x in done or smask or w <= maxw: continue
        done.add(x)
        pil = Image.open(io.BytesIO(d.extract_image(x)['image'])).convert('RGB')
        pil = pil.resize((maxw, round(pil.height * maxw / pil.width)), Image.LANCZOS)
        buf = io.BytesIO(); pil.save(buf, 'JPEG', quality=q, optimize=True, progressive=True)
        p.replace_image(x, stream=buf.getvalue())
d.save(out, garbage=4, deflate=True, clean=True)
print(len(done), 'images recompressed')
